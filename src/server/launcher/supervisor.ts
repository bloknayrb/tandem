/**
 * Claude Code supervisor — spawns Claude as a child of Tandem and guarantees
 * OS-level reaping when Tandem dies (via the tandem-reaper helper binary).
 *
 * Gating: HTTP mode only. Requires a `claude-code` integration with
 * `apply !== "skip"` in `integrations.json`. Otherwise no-op.
 *
 * Lifecycle:
 *   start() — read integration, spawn reaper(claude). Backoff on crash.
 *   relaunch(cwd?) — stop + respawn, optionally with a new cwd (/relaunch-here).
 *   stop() — SIGTERM the reaper; reaper forwards to Claude with 5s SIGKILL escalation.
 *
 * Session persistence: stores the last session ID **and the directory it was
 * created in** in `<appDataDir>/launcher-session.json`. On startup, attempts
 * `--resume <id>` only when the planned cwd still matches that directory —
 * Claude Code stores conversations per directory, so a resume from anywhere
 * else cannot succeed (see `sessionCwdMatches`). When Claude says the resumed
 * conversation is missing within the resume window, or a second consecutive
 * resume of it dies unexplained there, falls back to a fresh
 * `--session-id <uuid>` spawn (`shouldClearSession`).
 *
 * Moving Claude: a `relaunch`/`startFresh` that names a cwd also PERSISTS it to
 * the integration, so a later crash-restart — which rebuilds the plan with no
 * override — stays where the user put it (see `persistWorkingDirectory`).
 */

import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DELIVERY_STALL_MS } from "../../shared/constants.js";

import type { TandemEvent } from "../../shared/events/types.js";
import { isStartWorthy, isWakeWorthy } from "../../shared/events/wake-scope.js";
import type {
  ClaudeCodeIntegration,
  IntegrationConfig,
} from "../../shared/integrations/contract.js";
import { resolveClaudeLaunch } from "../../shared/integrations/detect-claude-cli.js";
import {
  CLAUDE_STREAM_JSON_FLAGS,
  GREETING_REPLY_WINDOW_MS,
  isLivenessOnlyEnvelope,
  type LauncherErrorCode,
  type LauncherSettings,
  type LauncherSettingsPatch,
  type LauncherStandby,
  REAPER_NOT_FOUND_MARKER,
  SUPERVISOR_GREETING_PROMPT,
  SUPERVISOR_INITIAL_PROMPT,
  SUPERVISOR_WAKE_PROMPT,
  serializeUserTurn,
  type TandemClaudeAfterSetup,
  type WorkingDirectoryIgnored,
} from "../../shared/launcher/contract.js";
import { OWNER_HANDLE_ENV, OWNER_HANDLE_URL_ENV } from "../../shared/owner-handle.js";
import { rejectUnsafeWindowsPrefix } from "../../shared/windows-path-safety.js";
import { isStoreLockHeld } from "../annotations/store.js";
import { subscribe, unsubscribe, wasForwardedExternally } from "../events/queue.js";
import { STDIO_BRIDGE_DIST } from "../integrations/apply.js";
import { createIntegrationsStore } from "../integrations/storage.js";
import { type AiRefusal, aiRefusal } from "../license/ai-refusal.js";
import { sanitizeForLog } from "../log-sanitize.js";
import { ownershipEnabled } from "../ownership-flag.js";
import { isTauriSidecar } from "../platform.js";
import { sessionIdForLog } from "../sessions/log-id.js";
import {
  endSpawn,
  markSpawnStarted,
  registerSpawn,
  type SpawnBind,
} from "../sessions/owner-handle-bind.js";
import type { LauncherFacts } from "../sessions/ownership.js";
import {
  buildRunMcpConfig,
  buildRunSettings,
  collectTandemPluginKeys,
  deleteRunFile,
  ensureLauncherDir,
  launcherDirFor,
  listInstalledTandemPluginKeys,
  loopbackBaseUrl,
  type PluginListLookup,
  type RunFileAcl,
  RunFileError,
  type RunFileReadBackReason,
  realRunFileAcl,
  runFileReadsBack,
  runFileText,
  sweepRunFiles,
  TANDEM_PLUGIN_KEY_MAX_LENGTH,
  writeRunFile,
} from "./run-files.js";
import {
  type LauncherSettingsRead,
  readLauncherSettings,
  updateLauncherSettings,
} from "./settings.js";

/**
 * Thrown by `relaunch` / `startFresh` when Tandem is unlicensed (#1521), BEFORE
 * anything is stopped — a refused relaunch never kills a running child. Carries
 * the refusal's own fields so the launcher route can answer 403 with the
 * envelope without importing the licence module.
 */
export class LicenseRefusedError extends Error {
  readonly refusal: AiRefusal;
  constructor(refusal: AiRefusal) {
    super(refusal.message);
    this.name = "LicenseRefusedError";
    this.refusal = refusal;
  }
}

interface SupervisorOpts {
  /** Directory containing `integrations.json` (typically `resolveAppDataDir()`). */
  integrationsBase: string;
  /**
   * Seam onto the event fan-out, for tests that need to drive wakes without
   * standing up the real queue's Y.Doc observers. Returns an unsubscribe fn.
   *
   * The default subscribes as `"external"`, and that is the load-bearing part:
   * the launched Claude is a consumer OUTSIDE this process, so it must sit
   * behind the queue's Solo gate (`shouldForwardExternally`) exactly as the SSE
   * consumers do. Subscribing as `"internal"` would bypass that gate and push
   * the user's Solo-held annotations at Claude — the precise leak WS-A2 exists
   * to prevent. `"external"` is also correct for `alreadyPushed` accounting: a
   * turn written to the child's stdin genuinely reaches Claude.
   *
   * Unlike the always-on local-model collaborator the `externalSubscribers`
   * docblock warns about, this subscription lives and dies with a running child
   * process, so `getSubscriberCount() > 0` stays a true statement about
   * something being attached rather than a constant.
   */
  subscribeToEvents?: (cb: (event: TandemEvent) => void) => () => void;
  /**
   * Seam onto the event fan-out for the gap watch (#2181): the subscription
   * held while NO spawn is subscribed, so an event in that window still owes
   * the next spawn a wake. Same shape as `subscribeToEvents`; see
   * `defaultSubscribeDuringGap` for why the default is not that one.
   */
  subscribeDuringGap?: (cb: (event: TandemEvent) => void) => () => void;
  /**
   * Override for `WAKE_LATCH_MAX_MS`, so the latch-breaker can be tested in
   * milliseconds rather than by waiting ten minutes.
   *
   * The latch exists precisely to convert a silent permanent failure into a
   * delayed one; leaving it unreachable from a test would mean the safeguard
   * against silent failure was itself unverified.
   */
  wakeLatchMs?: number;
  /**
   * Seam onto the "is the Claude CLI usable at all?" filesystem probe, so the
   * breaker-trip tests don't depend on whether the host running them happens
   * to have a `claude` binary installed.
   *
   * MUST stay synchronous. `scheduleRestart` sets `breakerTripped` and the
   * discriminated `lastError` in one tick, which is the only reason `status()`
   * can never observe one without the other; an async probe would open that
   * window silently, with nothing in the type to warn the next editor.
   */
  probeCliUsable?: () => boolean;
  /**
   * Seam onto the program the launcher spawns (#2199): an ABSOLUTE path, or
   * `null` when nothing startable resolves — then nothing is spawned and the
   * status reads `cli-unusable`. Defaults to `resolveClaudeLaunch().command`,
   * read per start. Synchronous for the same reason as `probeCliUsable`, which
   * defaults to "this resolves".
   */
  resolveClaudeCommand?: () => string | null;
  /**
   * Seam onto the licence decision (#1521). Defaults to the live `aiRefusal`,
   * which admits on its first line while the gate ships dark.
   */
  aiRefusal?: () => AiRefusal | null;
  /**
   * Override for `RESTART_BACKOFFS_MS`, so a test can drive the eleven crashes
   * the circuit breaker needs without waiting out the real 1s/5s/30s ladder.
   *
   * Same justification as `wakeLatchMs`: the breaker is a safeguard whose whole
   * job is to stop an invisible restart loop, and testing it through a mirror of
   * `scheduleRestart` rather than the function itself would verify the mirror.
   */
  restartBackoffsMs?: number[];
  /**
   * Called once, with a fixed string, when the supervisor gives up on a
   * Claude that kept refusing turns (`wake-delivery-failed`, #1868). Defaults
   * to a no-op.
   *
   * A seam rather than a direct `sentry.ts` import because that module imports
   * `./mcp/server.js`, which this file must not pull in. `index.ts` wires it to
   * `captureWarning`, which is inert unless the user opted in with
   * `TANDEM_SENTRY_DSN` — so by default nothing leaves the machine.
   */
  reportDeliveryTrip?: (message: string) => void;
  /**
   * Override for `TURN_RECEIPT_MS`, so the not-reading detector can be tested
   * in milliseconds. Same justification as `wakeLatchMs`: a safeguard against a
   * silent failure that no test can reach is itself unverified.
   */
  turnReceiptMs?: number;
  /**
   * Test-only stand-in for `os.homedir()` when confining the spawn cwd
   * (#1822 item 4a). `index.ts` never passes it, and a source pin in
   * `tests/server/launcher/other-ai-wiring.test.ts` keeps it that way: it
   * REPLACES the confinement root, so a production caller passing it would
   * silently move the boundary. It exists because vitest's temp dirs sit
   * outside `$HOME` on ubuntu (`/tmp`) but inside it on Windows, so without the
   * seam a fixture spawning in a temp dir would pass on one OS and fall back to
   * home on the other. Mirrors `resolveRouteCwd`'s seam.
   */
  homeOverride?: string;
  /**
   * Override for the `--resume` confirmation window, so a superseded-spawn test
   * can wait out the safeguard in milliseconds rather than 30 seconds. Same
   * justification as `wakeLatchMs`.
   *
   * Wired ONLY to the confirmation timer in `spawnOnce`. It is deliberately
   * **not** wired to `RESUME_CONFIRM_MS`'s second use — the `restartIndex`
   * backoff reset in `armBackoffReset` — which is a different timer that happens
   * to share the constant. That second use has its own seam,
   * `backoffResetMs`.
   */
  resumeConfirmMs?: number;
  /**
   * Override for the `restartIndex` backoff reset in `armBackoffReset`, which
   * defaults to `RESUME_CONFIRM_MS`. It exists so that reset's identity guard
   * (#2145: a predecessor's timer must not reset a successor's backoff) can be
   * tested in milliseconds. Same justification as `wakeLatchMs`.
   */
  backoffResetMs?: number;
  /**
   * Override for `EXIT_STREAM_DRAIN_MS`, the longest an exit verdict waits for
   * the child's stdout and stderr to end (#2358 S2), so a test of a pipe that
   * never ends can wait it out in milliseconds.
   */
  exitStreamDrainMs?: number;
  /**
   * Seam onto the `launcher-settings.json` read (#2195), so a test can make it
   * fail the way a held file does on Windows without racing an antivirus.
   * Defaults to `readLauncherSettings(integrationsBase)`.
   */
  readSettings?: () => Promise<LauncherSettingsRead>;
  /**
   * Milliseconds per configured idle minute (#2195). Default 60_000. A test
   * seam with the same justification as `wakeLatchMs`: the idle stop is a timer
   * nothing could otherwise reach in a test, and it scales the minutes from
   * both the spawn plan and `updateSettings`.
   */
  idleMinuteMs?: number;
  /**
   * Seam onto the event fan-out for the standby watch (#2196): the
   * subscription held while Tandem's Claude is not running by choice, so a
   * chat message can start it. Defaults to `defaultSubscribeDuringGap` — the
   * same `"internal"` + `wasForwardedExternally` subscription the gap watch
   * uses, for the same reasons: it delivers nothing, so it must not count as a
   * consumer, and the Solo gate and the licence refusal are decided once by the
   * push, never again here.
   */
  subscribeDuringStandby?: (cb: (event: TandemEvent) => void) => () => void;
  // Production must keep the default: `isStartWorthy` decides only "addressed
  // to Claude", never "may Claude see it", and relies on this subscription for
  // the Solo and licence half (the real-queue test pins the default).
  /**
   * Whether an AI session OTHER than Tandem's own Claude is live (#2196;
   * Bryan: "Not if another AI is on"). Given the Claude session ids of every
   * child this supervisor has spawned, so their leftover MCP entries — live
   * for up to a minute after a stop or a start-fresh — are not mistaken for
   * someone else's. A seam because the registry lives in `mcp/server.ts`,
   * which this module must not import; `index.ts` wires it. The default is
   * `() => false`, which is today's single-AI behaviour.
   */
  otherAiAttached?: (ownClaudeSessionIds: ReadonlySet<string>) => boolean;
  /**
   * The one-time greeting's marker (#2197; `greeting.ts`). `isOwed` is read at
   * every spawn and MUST stay synchronous (no await in the restart path);
   * `markDone` runs once the greeting reaches the chat. The default is "never
   * owed", so no test greets by accident; `index.ts` wires the real file.
   */
  greeting?: { isOwed: () => boolean; markDone: () => Promise<void> };
  /**
   * Seam onto `tandem_reply` (#2197): `cb` runs whenever a `tandem_reply`
   * lands a chat message, with the caller's Claude session id, undefined when
   * its transport sends none (`onTandemReply` in `mcp/awareness.ts`, wired in
   * `index.ts`; this module must not import the MCP layer). That is how the
   * supervisor learns the greeting arrived; a reply from a session it did not
   * spawn is not the greeting. With ownership on, `bound` is the reply's
   * transport fact (#2358 PR 3b-2c), and only a bound reply counts. Default:
   * never.
   */
  subscribeTandemReply?: (
    cb: (sessionId: string | undefined, bound?: boolean) => void,
  ) => () => void;
  /**
   * Seam onto `mcp/greeting-reply.ts` (#2227): the supervisor registers the
   * classifier that tells `tandem_reply` whether a reply is the one-time hello,
   * so the chat row can be tagged and announced as "Tandem's Claude is ready"
   * rather than "Claude replied". `index.ts` wires `setGreetingReplyClassifier`;
   * the default registers nothing, so every reply stays untagged.
   */
  registerGreetingReplyClassifier?: (
    fn: (query: {
      sessionId: string | undefined;
      replyTo: string | undefined;
      inProgress: boolean | undefined;
      bound?: boolean;
    }) => boolean,
  ) => () => void;
  /**
   * The user's chat right now (#2227; `snapshotUserChat` in
   * `mcp/greeting-reply.ts`): message ids and whether any is unread. Read when
   * the greeting turn is written and again when a reply is classified, so a
   * hello written while the user had chat waiting, or after a message arrived
   * during the turn, is not tagged — that reply may be an answer. Absent, or a
   * throw, means "unknown", which never tags.
   */
  userChatSnapshot?: () => { ids: ReadonlySet<string>; unread: boolean };
  /**
   * True while the user's mode is Solo, or cannot be read (#2197; Bryan,
   * 2026-10-14): the hello is unasked, and Solo means Claude speaks only when
   * spoken to, so a spawn in Solo sends its ordinary first turn and the
   * greeting stays owed for the first spawn in Tandem mode. `index.ts` wires
   * `readModeState`. The default is "never Solo"; a throw reads as Solo.
   */
  greetingHeldBySolo?: () => boolean;
  /**
   * The v1.0 setup walkthrough is owed (#2198; `integrations/walkthrough.ts`).
   * Read once, at `start()`: while it is, the boot does not start Tandem's
   * Claude even in the automatic mode (Bryan, 2026-10-14 — the walkthrough is
   * how the user meets the start choice, so it must not be inferred first).
   * The boot holds in `awaiting-start` instead, and the walkthrough's Keep or
   * Apply (`startAfterSetup`) releases it under the mode the user then has.
   * Synchronous; a throw reads as not owed. Default: never owed.
   */
  walkthroughPending?: () => boolean;
  /** Override for `GREETING_REPLY_WINDOW_MS`, for tests. */
  greetingWindowMs?: number;
  /**
   * The local period (#1123 A2): while Tandem chat is answered by a local
   * model, Tandem starts its own Claude automatically from nothing and wakes
   * it for nothing. `held` is guard 1 ("in the local period now");
   * `subscribe` tells the supervisor of each switch, and whether a switch
   * back to Claude was the user's own (`asked`). A seam because the switch
   * lives in `models/`, which this module does not import; `index.ts` wires
   * it. The default is never held — today's behaviour.
   */
  localPeriod?: {
    held: () => boolean;
    subscribe: (
      cb: (change: { to: "local" } | { to: "claude"; asked: boolean }) => void,
    ) => () => void;
  };
  /**
   * The address this server's MCP listener actually bound (#2358 PR 3a,
   * Ruling D14) — `httpServer.address()`, wired in `index.ts` (a source pin
   * holds the wiring). The run MCP config names it; anything but `127.0.0.1`
   * or `::1`, or null, means a spawn launches with neither run flag (R1.5).
   * Read only while ownership is on. Default: null.
   */
  getBoundMcpAddress?: () => { address: string; port: number } | null;
  /**
   * Whether this process holds the annotation store lock (R1.9): the boot
   * sweep of leftover run files runs only then. Defaults to the real
   * `isStoreLockHeld`; a seam so the sweep can be tested without the store.
   */
  storeLockHeld?: () => boolean;
  /**
   * The ACL steps the run files take on Windows (R1.6). Defaults to the real
   * ones; a spawn test injects no-ops so it does not shell out per spawn. The
   * real steps are proven in the `windows-acl-proof` job's run-files spec.
   */
  runFileAcl?: RunFileAcl;
  /**
   * Test-only: awaited after a spawn's run files are written and before the
   * re-checks (R1.8), so a test can land a stop, a shutdown, a restart or a
   * licence change during the write. Never passed by `index.ts`.
   */
  runFileWriteHold?: () => Promise<void>;
  /**
   * Test-only: the bridge script the run MCP config names. Defaults to
   * `STDIO_BRIDGE_DIST` (Ruling N). A seam because `TANDEM_STDIO_BRIDGE_DIST`
   * is honoured only inside the desktop sidecar (by argv, #2358 PR 2b), so a
   * test cannot reach the default through it. Never passed by `index.ts`.
   */
  stdioBridgeScript?: string;
  /** Test-only override for `os.homedir()` when finding the user settings file. */
  claudeSettingsHome?: string;
  /**
   * The installed-plugin lookup run before each spawn's run files are written
   * (smoke S1 on Windows; Bryan, 2026-11-26, "Ask Claude Code
   * (Recommended)"). Defaults to `listInstalledTandemPluginKeys`, which runs
   * `<claudeBin> plugin list --json`. A seam so a spawn test answers it
   * without running a CLI. Never passed by `index.ts`. Ownership on only.
   */
  listInstalledPlugins?: (opts: {
    claudeBin: string;
    env: NodeJS.ProcessEnv;
    cwd: string;
  }) => Promise<PluginListLookup>;
  /** Test-only: the run files' 32-hex name suffix, so a test can plant a file
   * or a link at the name. Never passed by `index.ts`. */
  runFileNameSuffix?: (kind: "mcp" | "settings") => string;
  /** Test-only override for `BIND_WINDOW_MS` (#2358 PR 3b-1). Ownership on only. */
  bindWindowMs?: number;
  /** Test-only override for `PRESENCE_SETTLE_MS` (#2358 PR 3b-1). Ownership on only. */
  presenceSettleMs?: number;
  /**
   * The waiting decision (#2358 PR 3b-2a; design §8.5): is anything waiting
   * for Tandem's Claude? Read by a start-or-wake pass before it wakes or
   * starts anything. MUST be synchronous and total — the supervisor never
   * awaits a document queue (design §4.4). Absent, or a throw, reads as
   * "nothing waiting", so a forgotten wiring starts nothing. Not Solo-gated
   * here: a Solo-held item is never waiting. `index.ts` passes ownership's
   * `tandemWorkWaiting` (#2358 PR 3b-2b1c-a; a source pin holds that).
   */
  workWaiting?: () => boolean;
}

/**
 * Why ownership asked the supervisor to start or wake Tandem's Claude (#2358
 * PR 3b-2a). The supervisor's own type: it and the ownership module do not
 * import each other, so ownership maps its `WakeCause` onto it (3b-2b1c-a). Goes into
 * a log line only; it carries no session or document id.
 */
export type StartOrWakeCause =
  | "document"
  | "message"
  | "solo-release"
  | "mode-known"
  | "user-annotation"
  | "departure";
/** The causes a log line may name; anything else is logged as `other`, so a
 *  caller that forwards an arbitrary string cannot put it in the log. */
const START_OR_WAKE_CAUSES: ReadonlySet<string> = new Set<StartOrWakeCause>([
  "document",
  "message",
  "solo-release",
  "mode-known",
  "user-annotation",
  "departure",
]);

/**
 * The events ownership adds to the standby watch (#2358 PR 3b-2b2; Bryan,
 * 2026-11-17: "Yes, a comment starts it" and "Yes, any thread reply"): a new
 * user comment, with or without a suggestion, and any user thread reply.
 * Never a highlight, and never a synthetic wake (the Solo release and the
 * switch back carry no document). The caller has already applied the Solo
 * gate, `hideFromAI`, the licence and the local period
 * (`wasForwardedExternally`), and notes never reach a forwarded event. This
 * answers only "might the user be asking Claude for something"; whether it is
 * Tandem's Claude's work is the waiting decision's, asked by the pass.
 */
function isOwnershipStartEvent(event: TandemEvent): boolean {
  if (event.type === "annotation:created") {
    return event.payload.annotationType === "comment" && Boolean(event.documentId);
  }
  return event.type === "annotation:reply" && event.payload.replyAuthor === "user";
}

/** An error's constructor name only, for the 3b-2a log lines: a decision
 *  supplied by another module may throw a message carrying a document or
 *  session id, which the log sink does not redact. */
function errorName(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}

/**
 * One spawn's owner-handle state and run files (#2358 PR 3a, R4.1). Exists only
 * while ownership is on. `discard` is its teardown (R4.3): idempotent, and it
 * ends ONLY this spawn — its handle stops binding, its transports stop counting
 * as bound, its run files are deleted. Moves no transport and no document.
 */
interface SpawnRun {
  readonly bind: SpawnBind;
  readonly mcpConfigPath: string;
  readonly settingsPath: string;
  /** What each file was written to hold, for the pre-spawn read-back. */
  readonly mcpConfigText: string;
  readonly settingsText: string;
  readonly args: readonly string[];
  discard(): void;
}

/** A spawn refused by the pre-spawn read-back of its run files (`spawnOnce`).
 * Its message names the file's kind and the closed-set reason, never its path
 * or contents. */
export class RunFileGuardError extends Error {
  constructor(
    readonly kind: "MCP config" | "settings file",
    readonly reason: RunFileReadBackReason,
  ) {
    super(`the run ${kind} does not read back as written (${reason})`);
    this.name = "RunFileGuardError";
  }
}

/** Why a spawn was torn down (#2358 PR 3b-1, Terms). The first set wins. */
type TeardownCause = "deliberate" | "sign-in" | "fault" | "child-error";

/** Why the latest spawn was judged failed to bind (R1.6). */
export type FailedBindReason = "window-expired" | "no-run-files" | "torn-down-unbound";

/**
 * One spawn's run state for presence (#2358 PR 3b-1, R1.1; Rulings C, F4).
 * Created flag on at `child = spawned`, numbered in order; 3a's bind state and
 * `SpawnRun` stay as they are. Outlives 3a's `endSpawn`: the judgement never
 * reads the bind state, which a spawn's `discard` has already ended by the time
 * its exit handler runs.
 */
interface SpawnRecord {
  readonly n: number;
  /** The spawn has run files, so it can bind at all. */
  readonly hasRunFiles: boolean;
  /** Its first `confirmBind` landed (latched in `onFirstBind`). */
  everBound: boolean;
  /** A turn was written to it, so its bind window is running or ran. */
  windowStarted: boolean;
  cause: TeardownCause | undefined;
  windowTimer: NodeJS.Timeout | null;
  /** Its `teardownTurnDelivery` ran. */
  tornDown: boolean;
  /** It was judged failed to bind (at most once). */
  judged: boolean;
}

/**
 * The supervisor's presence seam for Tandem's Claude (#2358 PR 3b-1, R2.7),
 * so 3b-2 does not reopen this code. `src/server/index.ts` subscribes
 * presence and the spawn-started event inside its supervisor setup (#2358 PR
 * 3b-2b4a), the run start (3b-2b4b) and the failed-bind event (3b-2b5).
 * Flag off every read is false and nothing is ever announced.
 */
export interface TandemPresenceSeam {
  /** The value last announced. */
  isPresent(): boolean;
  /** Each announced change of presence. Returns an unsubscribe fn. */
  subscribe(cb: (present: boolean) => void): () => void;
  /** Each run start (the latest spawn's first bind), after presence. */
  onRunStart(cb: () => void): () => void;
  /**
   * Each spawn's start (#2358 PR 3b-2b4a): its number and session id, right
   * after the spawn's session id is recorded, only for a spawn with a record
   * (flag on). A resumed spawn has the same id and a new number. Called
   * synchronously inside the spawn; each subscriber in its own catch.
   */
  onSpawnStarted(cb: (spawn: { n: number; sessionId: string }) => void): () => void;
  /**
   * Each failed-bind judgement of the latest spawn, with its reason.
   *
   * **Called synchronously from the judging site**: the child's exit verdict
   * (site a) — inside its exit handler, or, for a resumed, unconfirmed,
   * non-zero exit whose output had not ended, up to `exitStreamDrainMs` later
   * from a stream's end or the drain timer, after the restart is scheduled
   * (#2358 S2) — just before a stop releases the spawn's turn delivery
   * (site b), while `activeTurnDelivery` may still point at the spawn being
   * torn down, or from the bind window's timer when it expires (site c). At
   * site (c) the spawn is not torn down — teardown cancels that timer — so
   * `activeTurnDelivery` is that live, unbound spawn. A subscriber that writes
   * a turn, starts or wakes anything (ownership's `noteFailedBind`, 3b-2b5;
   * design §8.7) must defer that work (a microtask or later), or it writes
   * into a spawn the judging site is still acting on. Kept synchronous so the failed-bind
   * event precedes the presence announcement it causes.
   */
  onFailedBind(cb: (reason: FailedBindReason) => void): () => void;
  /** The live `standby !== "off"` read (design §8.1's widening arm). */
  standbyNotOff(): boolean;
  /**
   * The launcher's facts for ownership's published state (#2358 PR 5a-3):
   * the badge's hints and stale flag and the `CTRL_ROOM` summary. Null while
   * ownership is off.
   */
  launcherFacts(): LauncherFacts | null;
  /**
   * Each change (or possible change) of those facts, coalesced to one call
   * per synchronous run of writes. Returns an unsubscribe fn. Flag off never
   * called.
   */
  onFactsChanged(cb: () => void): () => void;
  /** Test-only diagnostics. */
  diagnosticsForTests(): {
    recomputes: number;
    settlePending: boolean;
    lastRunBound: boolean;
    /** Start passes that reached the op lock (#2358 PR 3b-2a), flag on only. */
    startPasses: number;
  };
}

/** How long a spawn may go from its first turn to its first bind (#2358 PR
 *  3b-1, R1.2; kept at 60 s by the reviewing session, 2026-11-17). Measured
 *  2026-11-17 (Windows 11, Claude Code 2.1.325, one sample): a fresh launcher
 *  child bound 25,974 ms after spawn. */
const BIND_WINDOW_MS = 60_000;
/** How long a settle-class loss of presence must hold before it is announced
 *  (#2358 PR 3b-1, R2.3, R2.4). */
const PRESENCE_SETTLE_MS = 5_000;

/** How long `stop()` waits for the run files' deletion (#2358 PR 3a). */
const RUN_FILE_DELETE_WAIT_MS = 1_000;

/** Mint an owner handle: `th_` + 32 base64url characters from 24 random bytes. */
function mintOwnerHandle(): string {
  return `th_${randomBytes(24).toString("base64url")}`;
}

/** A start the local period held (#1123 A2, R4.1). `work` is a start
 * start-or-wake owed for Tandem's Claude's own work (#2358 piece 36), kept
 * apart from a chat's `message` start because the switch back decides it by
 * its own rule (`onLocalPeriodChange`). */
type HeldStart = "boot" | "crash" | "licence" | "message" | "work";

/** Which held kind a start for a message or for waiting work records. */
type HeldAs = Extract<HeldStart, "message" | "work">;

/** Exported for test only — the `"external"` argument below is the single line
 * standing between Solo mode and a leak, so it needs a test that exercises the
 * real queue rather than an injected fake. */
export function defaultSubscribeToEvents(cb: (event: TandemEvent) => void): () => void {
  subscribe(cb, "external");
  return () => unsubscribe(cb);
}

/**
 * The gap watch's subscription (#2181). `"internal"`, NOT `"external"`: the
 * watch only sets a flag in this process and delivers nothing to anyone, and
 * `getSubscriberCount() === 0` is the sound negative the wake advisory and
 * `/health` rely on. Counting the watch as a consumer would make that negative
 * lie whenever it is the only subscriber.
 *
 * An internal subscriber bypasses the fan-out's external skip, so the callback
 * reads the push's own bound verdict (`wasForwardedExternally`) — the Solo gate
 * and the licence refusal (#1521) together, decided once in `pushEvent`. The
 * watch therefore owes a wake for exactly the events the child's external
 * subscription would have received, and never re-decides either. User content
 * held in Solo (`isUserPrivacyHeld`) is dropped before any fan-out, so it never
 * arrives here at all. The production default; exported so a test can run it
 * against the real queue.
 */
export function defaultSubscribeDuringGap(cb: (event: TandemEvent) => void): () => void {
  const gated = (event: TandemEvent): void => {
    if (wasForwardedExternally(event)) cb(event);
  };
  subscribe(gated, "internal");
  return () => unsubscribe(gated);
}

/**
 * Latch-breaker for wake coalescing: if a turn's `result` line never arrives,
 * treat the session as idle again after this long.
 *
 * `turnInFlight` is cleared by the CLI's `result` envelope. If that envelope
 * were ever missed — a shape change, a wedged turn, a dropped line — the latch
 * would stay set and the session would never be woken again, silently and
 * permanently. Deliberately generous: a real turn may legitimately run for
 * minutes, and the cost of breaking the latch early is only a redundant
 * `checkInbox` nudge (the CLI reads stdin as a stream and queues turns), while
 * the cost of never breaking it is a dead feature.
 *
 * Two known limitations, recorded rather than papered over:
 *
 * 1. Breaking the latch on a turn that is merely SLOW leaves two turns
 *    outstanding, and `result` envelopes carry no correlation id — so the
 *    first result to arrive clears the tracking for whichever turn is current.
 *    The consequence is bounded (an extra content-free nudge; never a lost
 *    one), and fixing it properly needs a turn id the wire protocol does not
 *    have. Widening the window is what keeps it rare.
 * 2. This cannot detect a reaper that is alive but has stopped forwarding to
 *    Claude: `write()` succeeds into the reaper's pipe, no `result` ever
 *    returns, and the latch simply expires every window. `result` is the only
 *    liveness signal available, so that state is indistinguishable from a very
 *    long turn. It is why the expiry logs at all. For a write to an IDLE
 *    child, `TURN_RECEIPT_MS` now catches that case sooner (#1867); a write
 *    made while a turn may still be running is left to this latch.
 */
const WAKE_LATCH_MAX_MS = 10 * 60_000;

/**
 * How long a write to an IDLE child may go without a stream-json receipt
 * envelope before the child is treated as alive-but-not-reading and ended
 * (#1867).
 *
 * A receipt check, not a completion timeout: any parsed envelope except the
 * liveness-only ones (`isLivenessOnlyEnvelope`, #2679) clears it, so
 * a turn that has started — however long it then runs — is never ended by it.
 * What the protocol offers, measured rather than assumed:
 *   - The CLI emits `system/init` once per turn, promptly after reading a turn
 *     written to an idle session: 0.87 s after a held-back write, and 12.7 s for
 *     the slowest first turn (docs/spikes/channel-push-stream-json.md,
 *     2026-08-04). Re-probed 2026-09-15 on claude 2.1.272 (Windows, isolated
 *     empty config dir): +0.43 s for turn 1, +0.02 s for turn 2.
 *   - A child that has not read a turn emits no turn envelope on stdout. From
 *     Claude Code 2.1.333 it may print `keep_alive` lines (per its changelog;
 *     when, and their exact shape, are unmeasured); they prove the process is
 *     alive, not that it read a turn, so they do not clear this check.
 * Not measured: `init` latency for a large `--resume` conversation, and
 * whether `init` is emitted for a turn written while another is still running.
 * The second is why such a write is never receipt-checked: `sendTurn` checks a
 * write only when every earlier turn on the spawn has had its `result`. It
 * counts turns rather than flagging one, because the latch-expiry flush can
 * leave two outstanding, and the first `result` must not re-arm the check while
 * the flushed turn may still be running a silent tool call.
 *
 * The value is policy, not measurement: about 14x the slowest first turn seen.
 */
const TURN_RECEIPT_MS = 180_000;
/** Handed to the stdin-gone handler by a receipt timeout, which ignores it. */
const RECEIPT_TIMEOUT: NodeJS.ErrnoException = Object.assign(new Error("no turn receipt"), {
  code: "ETURNRECEIPT",
});

interface SpawnPlan {
  integration: ClaudeCodeIntegration;
  cwd: string;
  /** Was `cwd` the caller's override, resolved and honored? False when no
   * override was passed, and false when one was passed but did not resolve —
   * in which case `cwd` is the configured directory or home, NOT the request.
   * The only honest answer to "did the move happen?", produced by the function
   * that decided it (`resolveCwd`) rather than reconstructed by a second
   * resolution of the same string. */
  cwdFromOverride: boolean;
  /** The saved `workingDirectory` was consulted and REJECTED, so `cwd` is
   * home instead, and why (#1822 item 4a). Carried to `status()` so Settings
   * can say the saved folder is not being honoured rather than display it as
   * though it were. Undefined when the saved value was honoured, absent, or
   * not consulted (an override was passed). */
  workingDirectoryIgnored: WorkingDirectoryIgnored | undefined;
  sessionId: string;
  resuming: boolean;
  /** The resumed session was left owing a sign-in re-check (#1780) by an
   * earlier supervisor — see `loginRecheckOwed`. Always false when fresh. */
  loginRecheckOwed: boolean;
}

/** The claude-code entry the supervisor will actually launch. `apply: "skip"`
 * means configured-but-disabled, so such an entry is not a launch candidate.
 *
 * Named and shared so the read (`readIntegration`) and the durable write
 * (`persistWorkingDirectory`) cannot drift: a mismatch would persist into an
 * entry the launcher never reads. `makeWorkingDirHandler` (api-routes.ts)
 * deliberately does NOT use this — see `persistWorkingDirectory`. */
function isLaunchableClaudeCode(i: IntegrationConfig): i is ClaudeCodeIntegration {
  return i.kind === "claude-code" && i.apply !== "skip";
}

/** Most tool names one denial line names; the rest are counted, not listed. */
const MAX_LOGGED_DENIALS = 5;

/**
 * One stderr line for a `result` envelope's `permission_denials` (#2286), or
 * null when there is nothing to say.
 *
 * Only each denial's `tool_name` is read, through `sanitizeForLog`. NEVER
 * `tool_input`: it can hold document text, a path, or a chat message, and
 * stderr lands in `tandem.log`. Every field is `typeof`-guarded because the
 * envelope is the child's untyped JSON, and a throw from `handleStdoutLine`
 * would reach the process's fatal-error handler.
 */
export function describePermissionDenials(value: unknown): string | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const names: string[] = [];
  for (const entry of value.slice(0, MAX_LOGGED_DENIALS)) {
    const name =
      entry !== null && typeof entry === "object"
        ? (entry as { tool_name?: unknown }).tool_name
        : undefined;
    names.push(typeof name === "string" ? sanitizeForLog(name) : "(unnamed)");
  }
  const more = value.length > names.length ? ` and ${value.length - names.length} more` : "";
  return `Claude Code refused ${value.length} tool call(s) in this turn for want of permission: ${names.join(", ")}${more}. A launched session has no one to approve a prompt (ADR-047 §4).`;
}

/** The last-resort working directory, canonicalized.
 *
 * `resolveCwd`'s other exit realpaths via `resolveSafeCwd`, and `plan.cwd` is
 * written verbatim into `launcher-session.json` and then compared by
 * `sessionCwdMatches`, whose contract is "both sides are realpath'd". A raw
 * `os.homedir()` breaks exactly that invariant on any host where $HOME is
 * reached through a symlink (enterprise NFS, a macOS data volume), so the
 * bare-restart spelling and the override spelling of the same folder compare
 * unequal — discarding a live conversation, and oscillating, because a
 * crash-restart lands on one spelling and an explicit restart on the other.
 *
 * `?? os.homedir()` preserves today's behaviour for the pathological case
 * where home itself does not resolve to a directory. */
export function homeCwd(): string {
  return resolveSafeCwd(os.homedir()) ?? os.homedir();
}

const SESSION_FILE_NAME = "launcher-session.json";
/** How long a resumed spawn must run before its session is considered
 * confirmed successful. If it exits non-zero before this threshold, the saved
 * session is cleared so the next spawn starts fresh. Must be strictly greater
 * than the longest observed `claude --resume <id>` probe time (~6 s on a slow
 * machine) — the old 5 s grace window was shorter than that probe, causing
 * the stale session to never be cleared (issue #1169). */
export const RESUME_CONFIRM_MS = 30_000;
/**
 * The longest a resumed, unconfirmed exit's verdict waits for the child's
 * stdout and stderr to end (#2358 S2). Node may emit `exit` before the last
 * stream data is read, and a doomed `--resume` writes its "No conversation
 * found" message and exits at once, so judging on `exit` alone would miss it.
 * Bounded because a pipe can stay open past the exit (a grandchild holding
 * it), and the restart must not wait on that. In practice both streams end
 * within milliseconds of the exit.
 */
const EXIT_STREAM_DRAIN_MS = 1_000;
const RESTART_BACKOFFS_MS = [1_000, 5_000, 30_000];

/** How long after a delivery kill (#1867/#1868) the status keeps reading
 * "restarting" while it waits for the exit that schedules the restart. Matches
 * `stopInternal`'s SIGTERM grace. Bounded so a stuck or SIGKILLed reaper, or
 * a failed wait on its exit, cannot hold the pill on "Restarting Claude…"
 * forever with no button (#2180). */
const DELIVERY_KILL_EXIT_GRACE_MS = 6_000;
/** Circuit breaker: if Claude crashes this many times within
 * CIRCUIT_BREAKER_WINDOW_MS, the supervisor gives up and surfaces via status.
 * Avoids unbounded restart-loop spam from a permanently-broken Claude binary. */
const CIRCUIT_BREAKER_MAX_ATTEMPTS = 10;
const CIRCUIT_BREAKER_WINDOW_MS = 5 * 60_000;
/** Errno codes a crash restart's `integrations.json` read retries on (#2125):
 * the ones a scanner, a sync client or a briefly exhausted descriptor table
 * produce and then release. On Windows a file another process holds open
 * shows up as EBUSY or EPERM; EACCES is kept for access-denied cases that
 * clear once the other process lets go. On POSIX, EPERM and EACCES are
 * usually permanent, so they loop, usually until the breaker trips; each
 * retry's log line carries the error. Anything else stays down for the
 * user's Restart, which shows the error. */
const TRANSIENT_READ_CODES: ReadonlySet<string> = new Set([
  "EPERM",
  "EACCES",
  "EBUSY",
  "EAGAIN",
  "EMFILE",
  "ENFILE",
]);
/** The only text `reportDeliveryTrip` is ever handed: no path, id, count or
 * content, so the opt-in report carries nothing about the user (#1868). */
const DELIVERY_TRIP_REPORT = "launcher: wake delivery failed on consecutive sessions";

/**
 * The `result` text a Claude Code that has never signed in answers EVERY turn
 * with (#1780). Measured 2026-09-15 against claude 2.1.272 on Windows 11, with
 * HOME, USERPROFILE, APPDATA, LOCALAPPDATA and CLAUDE_CONFIG_DIR pointed at an
 * empty temp dir, the stream-json flags, and stdin held open (fields elided):
 *
 *   {"type":"system","subtype":"init",...}
 *   {"type":"assistant",...}
 *   {"type":"result","subtype":"success","is_error":true,
 *    "result":"Not logged in · Please run /login","terminal_reason":"api_error",...}
 *
 * A second turn got the identical three envelopes. stderr stayed empty, and the
 * process exited (code 1) only once stdin was closed. So this is not a crash:
 * under the supervisor the CLI stays running and each wake earns another
 * refusal, which is why it is classified here and not in the exit handler.
 *
 * Anchored and case-sensitive, so a tool's own "you are not logged in" inside a
 * normal answer cannot match. An EXPIRED login was not measured; if it answers
 * differently this does not match, which fails soft to the old behaviour.
 */
const NOT_SIGNED_IN_RESULT = /^Not logged in\b/;

/** The one HTTP status an `api_error_status` reports for a credential that
 * is not valid: 401 (Bryan, 2026-11-27, "401 only signs out (Recommended)"). */
const AUTH_FAILURE_STATUS = 401;
/** The status of a valid credential refused access (Bryan, 2026-11-27): an
 * access error, surfaced, never a sign-out (`accessErrorOf`). */
const ACCESS_DENIED_STATUS = 403;

/**
 * Which sign-in failure, if any, a `result` envelope reports (#1780; smoke S3
 * on #2358, Bryan's "Treat it like signed out (Recommended)", 2026-11-26,
 * narrowed by his "401 only signs out (Recommended)", 2026-11-27). Both end
 * presence the same way; only the log line differs.
 *
 * - `not-signed-in`: the never-signed-in refusal, `NOT_SIGNED_IN_RESULT`.
 * - `auth-refused`: any other `is_error` result whose `api_error_status` is
 *   401 (S3 measured an invalid API key on Windows, Claude Code 2.1.332:
 *   `{"type":"result","subtype":"success","is_error":true,"result":
 *   "Invalid API key · Fix external API key","terminal_reason":"api_error",
 *   "api_error_status":401}`). Keyed on the status, not the text, so an expired
 *   or revoked credential worded differently still matches. A 403 is NOT a
 *   sign-in failure: the credential was accepted and the request refused
 *   (an organization or permission rule), so signing in again cannot fix it;
 *   `accessErrorOf` reports it instead. Any other API error, a 529 overload
 *   or a 500 among them, does not match either: the next turn may succeed.
 *
 * `is_error` must be exactly `true`: a successful answer that quotes either
 * never matches. The envelope is the child's untyped JSON, so every field is
 * type-checked before use.
 */
export function signInFailureOf(parsed: {
  is_error?: unknown;
  result?: unknown;
  api_error_status?: unknown;
}): "not-signed-in" | "auth-refused" | null {
  if (parsed.is_error !== true) return null;
  if (typeof parsed.result === "string" && NOT_SIGNED_IN_RESULT.test(parsed.result)) {
    return "not-signed-in";
  }
  if (parsed.api_error_status === AUTH_FAILURE_STATUS) return "auth-refused";
  return null;
}

/** The longest result text an access error's log line carries. */
export const ACCESS_ERROR_TEXT_MAX = 200;

/**
 * An access error (Bryan, 2026-11-27, "401 only signs out (Recommended)"):
 * an `is_error` result whose `api_error_status` is 403, answered with its
 * result text made safe to log, or `null` for any other envelope. Tandem's
 * Claude keeps running — no trip, no breaker, no sign-in remedy — and the
 * status shows `accessDenied` until a turn succeeds or the next spawn.
 *
 * The text is Claude Code's, so it is treated as untrusted: control and
 * bidi-formatting characters become spaces, anything shaped like a key (`sk-…`, or 24 or more
 * key characters in a row) becomes `[redacted]` BEFORE the cut, so a key
 * never survives partly, and it is cut to {@link ACCESS_ERROR_TEXT_MAX}.
 */
export function accessErrorOf(parsed: {
  is_error?: unknown;
  result?: unknown;
  api_error_status?: unknown;
}): string | null {
  if (parsed.is_error !== true || parsed.api_error_status !== ACCESS_DENIED_STATUS) return null;
  if (typeof parsed.result !== "string") return "(no message)";
  const text = parsed.result
    // Bidi marks, overrides and isolates too (U+200E/F, U+202A-E,
    // U+2066-9): they would let the untrusted text reorder how the rest of
    // the log line reads.
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point.
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, " ")
    .replace(/\bsk-[A-Za-z0-9_-]*/g, "[redacted]")
    .replace(/[A-Za-z0-9_+/=-]{24,}/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  if (text === "") return "(no message)";
  if (text.length <= ACCESS_ERROR_TEXT_MAX) return text;
  // Never end on half a surrogate pair: a lone high surrogate is not text.
  const cut = text.slice(0, ACCESS_ERROR_TEXT_MAX);
  const last = cut.charCodeAt(cut.length - 1);
  return `${last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut}…`;
}
/** RFC-4122 v4-shape UUID, accepted for `--session-id` / `--resume`.
 * Defense-in-depth: even though `launcher-session.json` is mode 0o600,
 * an attacker-controlled value flowing into `--resume` could hijack
 * Claude's loaded conversation state. Reject anything not UUID-shaped. */
const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Options for the two cwd-bearing lifecycle calls. */
export interface RelocateOpts {
  /**
   * Also write the requested folder to the integration's `workingDirectory`,
   * making the move outlive this spawn.
   *
   * Defaults to false, and the default is the safe one: a caller that merely
   * *has* a cwd (the recovery chip, which derives one from the active tab) must
   * not durably repoint Claude. Only a caller that knows the user named the
   * folder should set it. See `persistRequestedCwd`.
   */
  persistCwd?: boolean;
}

export interface Supervisor {
  start(): Promise<void>;
  /**
   * Stop and respawn. Omit `newCwd` to fall back to the integration's
   * configured directory.
   *
   * The conversation survives a same-folder restart; `startFresh` is the one
   * that always drops it. It does NOT survive a move — not by choice, but
   * because Claude Code stores conversations per directory (see
   * `sessionCwdMatches`). "Lost" there means Tandem loses its *pointer*: the
   * old conversation still exists on disk under the old directory, and can be
   * reached by running `claude --resume <id>` from that directory by hand.
   *
   * `newCwd` alone moves Claude for THIS spawn only. Pass
   * `{ persistCwd: true }` to also make it the integration's
   * `workingDirectory`, so later restarts stay there. The split is deliberate —
   * see `persistRequestedCwd` for why a cwd on the wire is not evidence that
   * the user chose that folder.
   */
  relaunch(newCwd?: string, opts?: RelocateOpts): Promise<RespawnResult>;
  /** Idempotent — safe to call when not running. */
  stop(): Promise<void>;
  /** Drop any persisted session and respawn fresh. Omit `cwdOverride` to use the
   * integration's configured directory; `opts.persistCwd` behaves as in
   * `relaunch`. Single atomic stop+clear+spawn under the supervisor lock. */
  startFresh(cwdOverride?: string, opts?: RelocateOpts): Promise<RespawnResult>;
  /** Current state for /api/launcher/status. */
  status(): SupervisorStatus;
  /** Re-read whether a launchable claude-code entry exists, WITHOUT starting
   * anything (#2180). `startAfterSetup` is what the setup wizard's Apply
   * calls; this remains for a caller that must not start Claude. */
  refreshConfigured(): Promise<void>;
  /**
   * After a setup-wizard Apply that wrote a claude-code entry (#2197): refresh
   * `configured` and, when nothing is running, the start mode is automatic,
   * nothing is stopped by choice, the licence admits it and no other AI is
   * attached, start Tandem's Claude. Resolves with the decision as soon as it
   * is made — before the spawn finishes — and never rejects; a failure after
   * that is recorded as `lastError`, where the status shows it.
   */
  startAfterSetup(): Promise<TandemClaudeAfterSetup>;
  /**
   * Resume a launcher the licence refused (#1521). Spawns only when no child
   * is alive, a refusal is recorded, no breaker is tripped and the user has
   * not stopped it — so it can never stop or double-spawn anything. A plan
   * read that throws is handled as a crash restart's is. Its one caller is
   * `POST /api/license/activate`'s success path.
   */
  resumeAfterLicence(): Promise<void>;
  /** The licence refusal that left the launcher down, or null when there is none. */
  licenceRefusal(): AiRefusal | null;
  /**
   * The Start control (#2195): start Tandem's Claude from standby, resuming
   * its conversation. A no-op answering `{spawned: true}` when a child is
   * already alive — it never relaunches a running Claude. Goes through the
   * same `respawn` as relaunch, so the licence refusal comes before anything
   * changes and a start from `off` moves the saved mode to `on-click`.
   */
  startByUser(): Promise<RespawnResult>;
  /**
   * Merge a settings patch into `launcher-settings.json` and apply it (#2195).
   * Switching to `off` stops Claude whatever state the supervisor is in —
   * including a crash restart that is only scheduled or mid-plan, which a
   * child-alive check would miss. Throws `SettingsNewerError` for a file a
   * newer Tandem wrote.
   */
  updateSettings(patch: LauncherSettingsPatch): Promise<LauncherSettings>;
  /** The settings this supervisor last read or saved successfully, or null
   * before any. What it is acting on while the file cannot be read. */
  appliedSettings(): LauncherSettings | null;
  /** Tandem's Claude's presence (#2358 PR 3b-1, R2.7), consumed by ownership
   * through `index.ts` (3b-2b4a). Ownership on only; flag off every read is false.
   * Optional so the test fakes of this interface need not implement it; the
   * real supervisor always has it. */
  tandemPresence?(): TandemPresenceSeam;
  /**
   * Wake a running Tandem's Claude for work that is its own (#2358 PR 3b-2a;
   * design §8.6). Ownership on only. Licence-refused, during a local-model
   * period, or with no live child, it writes and owes nothing. Never throws.
   * Called from outside only by ownership's run-start wake, through the sink
   * `index.ts` sets (#2358 PR 3b-2b4b; a source pin holds that). Optional for
   * the same reason as `tandemPresence`.
   */
  requestWake?(): void;
  /**
   * Start or wake Tandem's Claude for work that is its own (#2358 PR 3b-2a;
   * design §8.4 as the 3b-2a brief amends it). Fire-and-forget: returns
   * nothing, never throws, leaves no rejection unhandled. Ownership on only.
   * Dropped at the call when the licence refuses, the live standby is Off or
   * shutdown has begun; otherwise it joins the one queued start pass, which
   * asks the waiting decision first. Called by ownership's step-5 forward
   * through the sink `index.ts` sets (#2358 PR 3b-2b1c-a), which no
   * production path reaches until presence or the `tandem` record is wired.
   */
  startOrWake?(cause: StartOrWakeCause): void;
  /**
   * The own-spawn seam's two reads (#2358 PR 3b-2b3a), for ownership's
   * `setOwnSpawnSource`, which `index.ts` calls inside its supervisor setup
   * (3b-2b4a; a source pin holds that). `ownSpawn`: the live child's spawn number and
   * session id, null with no live child, flag off, or once its spawn is torn
   * down. `isOwnChildSession`: whether any child of this supervisor ever used
   * `sessionId`, case-folded. Optional for the same reason as `tandemPresence`.
   */
  ownSpawn?(): { n: number; sessionId: string } | null;
  isOwnChildSession?(sessionId: string): boolean;
  /**
   * When the live Tandem's Claude was last woken, for the stall banner's
   * hide (#2358 PR 3b-2e2, the owner's 2026-11-17 answer 3): the time the
   * latest turn still in flight was written, or now when a wake is queued
   * behind that turn (it is written when the turn ends). `null` with no turn
   * in flight, once the turn in flight has run for `DELIVERY_STALL_MS`, with
   * no live child, while a local model answers chat, and whenever ownership
   * is off. Says nothing about WHICH item the turn serves.
   * Never throws. Optional for the same reason as `tandemPresence`.
   */
  wokenAt?(): number | null;
}

/** What `relaunch` / `startFresh` did. `no-integration`: the plan found no
 * launchable claude-code entry, so nothing was spawned (#2180). Both stop the
 * running Claude before they plan, and `startFresh` also drops the saved
 * session, so either one ACTS and then reports this: a relaunch after the
 * entry was removed ends Claude, and a start-fresh discards the conversation
 * pointer. Acceptable, because the alternative is reading the store under the
 * lock before stopping, and a removed entry is a deliberate act. */
export type RespawnResult =
  | { spawned: true }
  /** `shutting-down` (#2358 PR 3a, Ruling M): a relaunch whose run files were
   * being written when Tandem began shutting down. Ownership on only.
   * `held-by-local-model` (#1123 A2): a message start held by the local period. */
  | {
      spawned: false;
      why: "no-integration" | "cli-unusable" | "shutting-down" | "held-by-local-model";
    };

/** Discriminated union: when `running === false` the extra fields are the
 * optional `lastError`, `restartPending` and `configured`; when `running === true` all process-level fields are
 * guaranteed present.
 *
 * `lastError` is deliberately absent from the `running: true` branch, and that
 * omission is only sound because `spawnOnce()` *clears* `lastError` once a
 * spawn actually starts. Without the clear, an error from a previous failed
 * spawn would sit in the closure invisibly for the whole run and then
 * resurface — attributed to nothing — the moment the user cleanly stopped a
 * perfectly healthy supervisor. The explicit `lastError?: undefined` below
 * encodes that invariant instead of leaving it to the reader. */
export type SupervisorStatus =
  | {
      running: false;
      lastError?: LauncherErrorCode;
      /** Tandem is already bringing Claude back: a restart timer is set, a
       * start or relaunch is in progress, or a delivery kill's exit is still
       * on its way (#2180). The client shows "Restarting Claude…" instead of
       * a Restart button, which would race the retry. */
      restartPending?: true;
      /** The last spawn plan found no launchable claude-code integration
       * (#2180). Refreshed only by a plan (start, relaunch, crash restart, a
       * wizard Apply that wrote a claude-code entry), never per status poll.
       * Any other change to `integrations.json` (a hand edit, or a wizard run
       * that removes the entry) shows up at the next plan. */
      configured?: false;
      /** Not running by choice (#2195): see `LauncherStandby`. Never set
       * beside a `lastError` — a failed stop is a diagnosis to show, not a
       * choice. Beside `restartPending` it means a Start from standby is in
       * progress. */
      standby?: LauncherStandby;
      /** Only beside `standby` (#2196): a chat message sent now would start
       * Tandem's Claude — no other AI is attached and the licence admits it. */
      startsOnMessage?: true;
      /** The greeting is late (#2197) — see `LauncherStatus`. */
      greetingLate?: true;
      /** Held by the local period (#1123 A2, R4.5) — see `LauncherStatus`. */
      heldForLocalModel?: true;
      /** The LAST spawn rejected the saved `workingDirectory` (#1822 item 4a)
       * — see `LauncherStatus`. */
      workingDirectoryIgnored?: WorkingDirectoryIgnored;
      /** Tandem's Claude's latest run failed to bind (#2358 PR 3b-2e1,
       * ownership design §3.3, §8.7) — see `LauncherStatus`. Flag on only. */
      bindFailed?: true;
    }
  | {
      running: true;
      /** Tandem's Claude's latest run failed to bind (#2358 PR 3b-2e1,
       * ownership design §3.3, §8.7) — see `LauncherStatus`. Flag on only. */
      bindFailed?: true;
      /** The LAST spawn rejected the saved `workingDirectory` and ran in home
       * (#1822 item 4a). Present only when it did. Deliberately not cleared on
       * exit or stop: it describes the last launch, and the next spawn
       * recomputes it. */
      workingDirectoryIgnored?: WorkingDirectoryIgnored;
      /** PID of the reaper process. Claude's own PID is intentionally not
       * exposed — the reaper is the lifecycle owner. */
      reaperPid: number;
      cwd: string;
      sessionId: string;
      resuming: boolean;
      /**
       * A turn written to the child has not yet been closed — the spawn's
       * `turnInFlight`. Cleared by ANY `result` envelope (they carry no
       * correlation id), by the `WAKE_LATCH_MAX_MS` expiry, by a failed write,
       * by `onNoReceipt`, and by teardown; `flushPendingWake` can set it straight
       * back on a `result` or a latch expiry when a wake was owed. True during
       * the bootstrap turn and a resumed spawn's login-recheck turn too.
       *
       * It inherits both limitations documented on `WAKE_LATCH_MAX_MS`: a slow
       * turn whose latch broke reads idle while still working, and a reaper that
       * stopped forwarding reads busy until the receipt check or the latch. It
       * says nothing about WHICH message the turn serves — the chat pickup row
       * (#2165) owns that.
       */
      busy: boolean;
      /** Wall-clock ms when this child was spawned. An MCP connection carrying
       * `sessionId` but initialized before this belongs to an earlier child
       * resumed under the same UUID. Internal: the status route sends only the
       * derived `attached` boolean. */
      spawnedAt: number;
      /** The greeting is late (#2197) — see `LauncherStatus`. */
      greetingLate?: true;
      /** Not woken while a local model answers chat (#1123 A2, R4.5). */
      heldForLocalModel?: true;
      /** The last API error was a 403 and no turn has succeeded since — see
       * `LauncherStatus`. */
      accessDenied?: true;
      /** Never set: a running supervisor has, by construction, no pending
       * fatal error. Present as an explicit `undefined` so `status.lastError`
       * type-checks on the un-narrowed union. */
      lastError?: undefined;
    };

/**
 * Did Claude say it has no conversation under `sessionId`? This is the CLI's
 * own verdict that a `--resume` is doomed, and the only exit evidence that
 * tells a doomed resume from a kill on Windows, where both exit 1 (a
 * `taskkill`'d Claude relays as 1; measured on Windows 11, Claude Code
 * 2.1.332, #2358 smoke row S2). No exit code is such evidence, which is why
 * `shouldClearSession` keeps every other unexplained exit once.
 *
 * The text, as measured: `No conversation found with session ID: <id>` — on
 * stderr in text mode (2.1.143, docs/spikes/cli-session-resume-spike.md) and,
 * under the launcher's stream-json flags, as an entry of the `result`
 * envelope's `errors` (2.1.332, logged as `[Claude] Output error: …`). The
 * spawn checks both streams.
 *
 * The match is loose where wording drift is cheap and strict where a false
 * match is not:
 *   - case-insensitive, so a change of capitals does not defeat it;
 *   - anchored at the start of the text, after leading colour codes and at
 *     most one one-word label (`Error: `, `[error] `); both measured forms
 *     start with the phrase itself. Not anywhere in it: an errored envelope's `result` can carry a
 *     quoted log line ("I saw: [Claude] Output error: No conversation…"), and
 *     that is not Claude's verdict on this spawn;
 *   - THIS spawn's session id must follow the phrase directly (after an
 *     optional colon, whitespace and opening quote), so only a verdict about
 *     the conversation being resumed can clear it. Not merely somewhere in the
 *     line: stderr also carries what Claude's MCP children print, and a line
 *     naming another id with ours later in it is not about ours.
 * A false match loses a live conversation; a miss costs one retry. If Claude
 * Code rewords or re-prefixes the message, this stops matching and a doomed
 * resume's exit reads as unexplained: kept once, then cleared on the second
 * consecutive one (`shouldClearSession`). That fails safe, at the price of one
 * doomed retry and its backoff.
 */
export function saysNoConversation(text: string, sessionId: string): boolean {
  const phrase = NO_CONVERSATION_AT_START.exec(text);
  if (phrase === null) return false;
  const named = text.slice(phrase[0].length).replace(/^\s*:?\s*["'`]?/, "");
  return named.toLowerCase().startsWith(sessionId.toLowerCase());
}
/** Leading whitespace and SGR colour codes, then at most one label — a single
 * word and a colon (`Error:`) or a short bracketed tag (`[error]`) — then the
 * phrase. A single word, so a quoting sentence ("The log says: No
 * conversation…") is not a label. */
const NO_CONVERSATION_AT_START =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matches ANSI colour codes
  /^(?:\s|\u001b\[[0-9;]*m)*(?:(?:[\w-]{1,16}:|\[[^\]\n]{1,16}\])\s*(?:\u001b\[[0-9;]*m)*)?no conversation found with session id/i;

/**
 * Pure decision: should the saved session be cleared after a spawn exits?
 * Exported for unit testing. Never, unless the spawn was a resume (`resuming`)
 * that exited non-zero before running long enough to count as resumed
 * (`resumeConfirmed`). Then, by exit shape:
 *   - `code === null` (the reaper itself died by a signal: `stopInternal`'s
 *     SIGKILL escalation, every `kill()` on Windows, where Node's
 *     `TerminateProcess` reports `code = null`): keep.
 *   - Claude said it has no such conversation (`noConversationFound`, see
 *     `saysNoConversation`): clear at once, whatever the code. That is the
 *     doomed `--resume` this gate exists for, and the message is the CLI's
 *     own word on it, so even an exit we caused cannot make it wrong.
 *   - an intentional kill of ours that ended the way our kill ends
 *     (`isOurKillExit`: `commandedKill` AND the code is our SIGTERM's 143 or
 *     its escalation's 137): keep, every time, without spending the retry
 *     below. Our own kill says nothing about whether the conversation
 *     exists, and it is never an automatic loop: each one is a Restart,
 *     relaunch, stop, Off, idle stop or the sign-in kill. Any other code under
 *     a kill of ours is Claude's own exit, which the kill merely raced (a
 *     doomed exit 1 landing as the user clicks Restart), and falls through.
 *   - any other non-zero exit: keep ONCE, so a one-off death resumes the same
 *     conversation; clear when an earlier resume of the same session id already
 *     died that way (`priorUncommandedDeaths >= 1`). No exit code says the
 *     conversation is missing, so none clears on its own: Linux and macOS relay
 *     Claude's signal death as `128 + signum` (143, 137, 134…;
 *     `reaper/src/linux.rs`, `macos.rs`), and a fault kill follows such a death
 *     rather than causing one; Windows relays a kill as 1 and a native crash as
 *     its NTSTATUS truncated to a byte (0xC0000005 → 5, 0xC0000409 → 9,
 *     0xC00000FD → 253, 0xC0000094 → 148); 1 is also a JS crash and the
 *     reaper's own setup failures, 125 its Linux fork child's
 *     (`CHILD_SETUP_FAILED`: no parent-death signal, or the reaper gone before
 *     exec), and 127 its failed exec of a command resolved moments earlier (a
 *     missing CLI, not a missing conversation). A doomed resume whose message
 *     this build no longer matches, or whose output did not end within
 *     `EXIT_STREAM_DRAIN_MS` of its exit, lands here too. Keeping it
 *     unconditionally loops forever on a session that kills Claude every time
 *     it loads (a V8 abort on a huge transcript, 134) or fails to load for a
 *     reason the message does not name: each death lands inside the confirm
 *     window, so the backoff never resets and the breaker's window never fills.
 */
export function shouldClearSession(opts: {
  resuming: boolean;
  code: number | null;
  resumeConfirmed: boolean;
  /**
   * The supervisor ended this reaper ON PURPOSE (`commandKill`: `stopInternal`
   * — Restart, relaunch, stop, Off, idle stop — and the sign-in kill), recorded
   * before the signal is sent and only while the reaper had not yet exited.
   * Deliberately NOT `ChildProcess.killed`: the stdin-gone, delivery-fault and
   * receipt kills also set `killed`, and they fire BECAUSE Claude died — the
   * OOM killer or an outside SIGTERM ends Claude mid-turn, the write fails with
   * EPIPE, the fault kill lands on a reaper already relaying 137 or 143.
   * Counting those as ours would keep a doomed session every time, the loop
   * `priorUncommandedDeaths` bounds.
   */
  commandedKill: boolean;
  /** This spawn's Claude printed the no-conversation message naming its own
   * session id (`saysNoConversation`). */
  noConversationFound: boolean;
  /** Consecutive earlier resumes of this session id that died unconfirmed in a
   * shape kept on the one-retry allowance (`isUncommandedResumeDeath`). */
  priorUncommandedDeaths: number;
}): boolean {
  if (!opts.resuming || opts.resumeConfirmed || opts.code === null || opts.code === 0) {
    return false;
  }
  if (opts.noConversationFound) return true;
  if (isOurKillExit(opts.code, opts.commandedKill)) return false;
  return opts.priorUncommandedDeaths >= 1;
}

/**
 * Did this exit come from an intentional kill of ours? The supervisor sends
 * the reaper SIGTERM only, which it forwards and escalates to SIGKILL after
 * its grace (`reaper/src/relay.rs`, used by `linux.rs` and `macos.rs`, #1994),
 * so our kill relays as 143 or 137 and nothing else on Linux and macOS. (A
 * `null` code — the reaper itself killed, as every kill on Windows is — never
 * reaches here: it is kept outright.)
 * `commandKill` records the kill whenever the reaper has not yet exited, even
 * if Claude already had, so the code is what proves our kill ended it.
 */
function isOurKillExit(code: number | null, commandedKill: boolean): boolean {
  return commandedKill && (code === 128 + 15 || code === 128 + 9);
}

/** The one-retry half of `shouldClearSession`: true when this exit is kept
 * only on that allowance, so the caller counts it — a resumed, unconfirmed,
 * non-zero exit that neither carried the no-conversation message nor came
 * from an intentional kill of ours (`isOurKillExit`). Our own kill never
 * spends the retry. */
function isUncommandedResumeDeath(opts: {
  resuming: boolean;
  code: number | null;
  resumeConfirmed: boolean;
  commandedKill: boolean;
  noConversationFound: boolean;
}): boolean {
  return (
    opts.resuming &&
    !opts.resumeConfirmed &&
    opts.code !== null &&
    opts.code !== 0 &&
    !opts.noConversationFound &&
    !isOurKillExit(opts.code, opts.commandedKill)
  );
}

/** Contents of `launcher-session.json`. */
interface SavedSession {
  sessionId: string;
  /** Directory the session was created in — *created*, not last-used:
   * `writeSavedSession` only fires when `resuming` is false, so a resumed
   * session never rewrites the record.
   *
   * `undefined` for files written before this field existed, AND for a present
   * but non-string value. The two are treated identically, deliberately: unlike
   * `sessionId` — which gets a UUID-shape gate because a tampered value flows
   * into `--resume` — a bad `cwd` can only cost one doomed resume, so the
   * permissive branch is cheaper than a second log line.
   *
   * That bound covers the shapes this branch can DETECT (absent, or
   * present-but-not-a-string → `undefined` → treated as a match). A well-typed
   * but *wrong* `cwd` — reachable because this file is not written atomically,
   * so a kill mid-write can truncate it — costs the opposite and worse thing:
   * a guaranteed mismatch, a fresh UUID, and this single-slot file overwritten,
   * i.e. a discarded conversation with no doomed resume at all. Nothing here
   * can tell that case from a real relocation, which is why the file should
   * eventually be written atomically. */
  cwd?: string;
  /** Present (and `true`) only while this session owes a sign-in re-check
   * (#1780). Persisted rather than held in memory alone because the sign-in
   * trip's SIGTERM keeps this file, so after a Tandem restart the next launch
   * RESUMES — and a resumed spawn writes no turn unless something says it owes
   * one. Anything but a literal `true` reads as not owed. */
  loginRecheckOwed?: boolean;
}

/**
 * May the saved session be resumed by a spawn planned for `plannedCwd`?
 *
 * **The load-bearing fact: Claude Code scopes conversations to the working
 * directory they were created in.** A session minted in folder A cannot be
 * resumed from folder B — measured against the real CLI (2.1.223, 2026-08-05),
 * where `claude --resume <id>` from another directory printed
 * `No conversation found with session ID` and exited 1.
 *
 * That behavioural contract is what this gate depends on. The mechanism behind
 * it — a per-directory store under `~/.claude/projects/<encoded-cwd>/` —
 * is recorded only to explain WHY, and is deliberately not relied on: nothing
 * in Tandem reads that path, no test pins it, and Claude Code may restructure
 * it in any release without this file noticing.
 *
 * Without the gate, that exit is indistinguishable from a crash, so the
 * launcher would attempt the doomed resume, trip `shouldClearSession` (losing
 * the conversation anyway), and schedule a restart — one wasted spawn and a
 * backoff cycle to reach the fresh session it could have started with. Worse,
 * the whole sequence is invisible: the relaunch route already answered
 * `{ ok: true }`. (That chain holds because `RESUME_CONFIRM_MS` exceeds the
 * CLI's ~6s detection; drop it below and a doomed resume would instead be
 * marked confirmed and the dead session KEPT. See the exit handler.)
 *
 * This is the single place that decides it, so every source of a cwd change —
 * `/relaunch` with a cwd, a Settings working-directory edit, a hand-edited
 * `integrations.json` — is covered by construction rather than one at a time.
 *
 * **An unknown origin is treated as a match.** Files written before `cwd` was
 * recorded carry no origin, and the overwhelmingly common case is that nothing
 * moved. Assuming a mismatch would discard a live conversation on upgrade for
 * everyone; assuming a match preserves it, and costs at most the one doomed
 * resume that is today's unconditional behaviour.
 *
 * The cost is real but bounded, and the bound is worth stating precisely: a
 * legacy file that keeps resuming in the same folder is NEVER upgraded, because
 * `writeSavedSession` only fires when `resuming` is false. So such a user stays
 * on the permissive branch indefinitely — and pays exactly once, on their FIRST
 * relocation, which takes the doomed resume, clears the session, and writes a
 * cwd-carrying record. Every later move is gated properly.
 *
 * `platform` is injectable so both comparison branches run on every CI host —
 * vitest runs on `ubuntu-latest` only, which would otherwise leave the win32
 * branch verified nowhere but a maintainer's laptop. Mirrors `resolveRouteCwd`'s
 * `homeOverride` seam.
 */
export function sessionCwdMatches(
  savedCwd: string | undefined,
  plannedCwd: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (savedCwd === undefined) return true;
  return samePath(savedCwd, plannedCwd, platform);
}

/**
 * Attach the one listener that turns a child-stdin write failure into
 * "this child is gone" instead of an uncaughtException (#1757).
 *
 * Any 'error' on the child's stdin means the pipe peer is gone or has stopped
 * accepting writes; nothing we can do with this child recovers it, and
 * index.ts's fatal handler would otherwise exit the whole server. Codes seen:
 * EOF (Windows, libuv UV_EOF — the write raced the child's exit; measured
 * 12/12 in probe-a5-r1/p10-exit-race.mjs on Node 24.14.1), EPIPE (POSIX). The
 * code is logged verbatim so an unseen one is visible rather than fatal.
 *
 * Ordering, measured: the write CALLBACK in sendTurn fires first (one per
 * queued write), then this event once, in a later tick. Both re-arm the wake;
 * running the pair 1..N times is idempotent because `stdin.writable` is
 * already false by the first callback, so a flushPendingWake() interleaved
 * from a `result` envelope takes sendTurn's early return and leaves the flag
 * set — do not move the re-arm above clearLatch() or relax that guard.
 */
export function attachChildStreamErrorHandlers(
  child: {
    stdin?: NodeJS.WritableStream | null;
    stdout?: NodeJS.ReadableStream | null;
    stderr?: NodeJS.ReadableStream | null;
  },
  onChildGone: (err: NodeJS.ErrnoException) => void,
): void {
  if (child.stdin) {
    child.stdin.on("error", (err: NodeJS.ErrnoException) => {
      console.error(
        `[Launcher] Claude stdin write failed (${err.code ?? err.name}) — treating the session as gone`,
      );
      onChildGone(err);
    });
  }
  // The READ halves are log-only and deliberately NOT routed through
  // onChildGone: a read error is not evidence the child stopped accepting
  // writes, and killing on one would be new behaviour with nothing measured
  // behind it. They still need a listener — a Readable emitting 'error' with
  // zero listeners throws by EventEmitter contract, which is #1757's exact
  // mechanism and exact blast radius, one stream over.
  for (const [name, stream] of [
    ["stdout", child.stdout],
    ["stderr", child.stderr],
  ] as const) {
    stream?.on("error", (err: NodeJS.ErrnoException) => {
      console.error(
        `[Launcher] Claude ${name} error (${err.code ?? err.name}) — logged only; a read error is not evidence this child stopped accepting writes, so it is not killed here`,
      );
    });
  }
}

// Exported rather than an inline arrow inside `spawnOnce` so each guard is
// driven directly: as an anonymous arrow its guards would be reachable only
// through a full spawn and testable only through a mirror asserting nothing
// about the shipped code. `isCurrent` is a thunk, not a captured boolean:
// `child` is reassigned by later spawns and a snapshot would freeze the
// identity check into always-true, which is the guard's whole point.
export function makeStdinGoneHandler(
  spawned: Pick<ChildProcess, "exitCode" | "signalCode" | "kill">,
  isCurrent: () => boolean,
  /** Told that THIS handler is about to end the child, after both guards
   * passed. The caller counts it (#1868); it may be called more than once for
   * one child, because `signalCode` is only set at exit. */
  onKill?: () => void,
): (err: NodeJS.ErrnoException) => void {
  return () => {
    // A child whose stdin refuses writes can never be woken again, alive or
    // not: end it and let the exit handler run the restart ladder. Identity- and
    // liveness-guarded like the resets at :1104-1109; try/catch because this
    // runs inside a stream 'error' emit and a throw here IS an
    // uncaughtException (the :1221-1230 hazard, measured in probe-a5-r1/p2-throw.mjs).
    // ZERO-ARG on purpose. Root tsconfig sets `noUnusedParameters: true` and
    // tsconfig.server.json extends it, so naming an unread `err` here is a
    // day-one TS6133 (measured on the repo's own toolchain: typescript 5.9.3,
    // `'err' is declared but its value is never read`, exit 2; renaming to
    // `_err` clears it). A zero-arg function is assignable to
    // `(err: NodeJS.ErrnoException) => void`, and it also documents that this
    // handler ignores the error object — the logging already happened in
    // attachChildStreamErrorHandlers. Round 6 widened this parameter's TYPE;
    // nobody attacked the PARAMETER.
    if (!isCurrent()) return;
    if (spawned.exitCode !== null || spawned.signalCode !== null) return;
    onKill?.();
    try {
      spawned.kill("SIGTERM");
    } catch {
      // best-effort, same as stopInternal
    }
  };
}

/**
 * Full argument vector handed to the `claude` binary, in order.
 *
 * Module-scope and exported (mirroring `resolveSafeCwd` below) so the wire
 * shape can be asserted without spawning anything: this vector IS the
 * launcher's half of the CLI contract, and #1267 changed it with no coverage.
 * Takes only the two fields it reads so callers/tests don't have to construct
 * a whole `SpawnPlan`.
 */
export function buildClaudeArgs(
  plan: { sessionId: string; resuming: boolean },
  run?: { mcpConfigPath: string; settingsPath: string },
): string[] {
  const args = [...CLAUDE_STREAM_JSON_FLAGS];
  // The run files (#2358 PR 3a, R1.7), only for a spawn whose files were
  // written (ownership on): always paths, never inline JSON, because argv is
  // visible to other users on the machine. The session flag stays last.
  if (run) args.push("--mcp-config", run.mcpConfigPath, "--settings", run.settingsPath);
  // --resume replays an existing conversation; --session-id names a new one.
  // Passing both is an error, so this is strictly either/or.
  if (plan.resuming) {
    args.push("--resume", plan.sessionId);
  } else {
    args.push("--session-id", plan.sessionId);
  }
  return args;
}

/**
 * The desktop-only variables that must NOT reach the auto-launched session
 * (#1787 review).
 *
 * `sidecar.rs`'s `sidecar_env_pairs` sets both on the sidecar child, and
 * `tauri-plugin-shell` never calls `env_clear()`, so without this they reach
 * the launched Claude Code and every command run inside it. That is the same
 * inheritance that makes `TANDEM_TAURI_SIDECAR` unusable as a provenance
 * discriminant (see `isTauriSidecar` in `platform.ts`) — but where that was
 * fixed by deriving `flavor` from argv, the DIRECTORY the flavor is compared
 * against still came from the inherited variable, so an npm `tandem` in an
 * auto-launched session resolved the DESKTOP's app-data root, derived
 * `flavor: "npm"`, read a `"desktop"` stamp there and `process.exit(1)` — while
 * `refusalMessage` told the user to "Set TANDEM_APP_DATA_DIR", a variable they
 * never set and cannot see. `tandem doctor` and `tandem setup --apply` read and
 * wrote that root for the same reason.
 *
 * `TANDEM_DATA_DIR` (the resource/sample base) goes with it: it takes the same
 * value from the same call and has the same inheritance.
 *
 * **`TANDEM_TAURI_SIDECAR` is deliberately NOT in this list.** Its existing
 * consumers (`integrations/apply.ts`, `cli/doctor.ts`) read it as a soft "am I
 * under the desktop app" hint and nothing keys a destructive decision on it;
 * removing it here would be a behaviour change outside this fix, and the
 * provenance decisions that matter already use argv.
 */
export const DESKTOP_ONLY_ENV_KEYS = ["TANDEM_APP_DATA_DIR", "TANDEM_DATA_DIR"] as const;

/**
 * Tandem's own secrets, which must not reach the launched Claude Code or any
 * shell command it runs (#1822 item 4).
 *
 * **A denylist, never an allowlist.** An allowlist would silently drop what
 * Claude Code itself needs from the user's environment — `PATH`,
 * `HOME`/`USERPROFILE`, proxy variables, `ANTHROPIC_*`, `CLAUDE_*` — and break
 * launches in ways no Tandem test would see.
 *
 * - `TANDEM_AUTH_TOKEN` — the sidecar's bearer token (`sidecar.rs` sets it).
 * - `CLAUDE_PLUGIN_OPTION_AUTH_TOKEN` — the same token under the plugin-option
 *   name, which `resolveAuthTokenCandidate` ranks above `TANDEM_AUTH_TOKEN`.
 * - `TANDEM_SENTRY_DSN` — the operator's crash-reporting DSN.
 *
 * - `TANDEM_OWNER_HANDLE` — the owner handle (#2358 PR 3a, R5.1). Stripped
 *   unconditionally (Ruling I) so the child never inherits one from this
 *   server's environment; its bridge gets one only from the run MCP config.
 * - `TANDEM_OWNER_HANDLE_URL` — not a secret: stripped so that only the
 *   launcher's own `--mcp-config` entry can supply it (R2.2).
 *
 * Nothing the launched session starts needs the env copy on the desktop's
 * loopback bind: loopback requests skip bearer auth (`auth/middleware.ts`),
 * and every config-spawned bridge or shim carries the token in its OWN config
 * `env` (`integrations/apply.ts`, `cowork_installer.rs`), which is not this
 * inheritance.
 */
export const TANDEM_SECRET_ENV_KEYS = [
  "TANDEM_AUTH_TOKEN",
  "CLAUDE_PLUGIN_OPTION_AUTH_TOKEN",
  "TANDEM_SENTRY_DSN",
  OWNER_HANDLE_ENV,
  OWNER_HANDLE_URL_ENV,
] as const;

/**
 * One-shot start-up signals the desktop shell hands THIS server, which mean
 * nothing to the launched Claude Code (#2479).
 *
 * - `TANDEM_OPEN_FILE` — the document the user double-clicked to cold-start
 *   the app (`sidecar.rs`, first spawn only; an npm `tandem` honours a
 *   hand-exported one the same way, `.env.example`, and the strip covers
 *   that too). Inherited, a `tandem` started from the launched session's
 *   shell would open that document again, and every command the session runs
 *   could read a path the user never gave it.
 * - `TANDEM_DEFER_LAUNCHER` — the start-at-login deferral (#1236). It is
 *   honoured only beside `TANDEM_TAURI_SIDECAR=1`, which is deliberately
 *   still inherited (see {@link DESKTOP_ONLY_ENV_KEYS}), so a `tandem` started
 *   from the launched session's shell would read both and hold its own
 *   launcher for a Start its user has no reason to press.
 *
 * Both are read only by `src/server/index.ts` and
 * `launcher/initial-reason.ts`, at this server's own start. This is not the
 * fix for third-party variables in the user's environment: whether those
 * reach the launched session is #2479's open decision, and
 * `docs/spikes/launcher-child-env.md` holds its facts.
 */
export const SIDECAR_SIGNAL_ENV_KEYS = ["TANDEM_OPEN_FILE", "TANDEM_DEFER_LAUNCHER"] as const;

/**
 * The environment the launched Claude Code is spawned with: ours, minus
 * {@link DESKTOP_ONLY_ENV_KEYS}, {@link TANDEM_SECRET_ENV_KEYS} and
 * {@link SIDECAR_SIGNAL_ENV_KEYS} — and, for
 * the Tauri sidecar only, minus `NODE_ENV`.
 *
 * `NODE_ENV` is set to `production` on the packaged sidecar by `sidecar.rs`
 * (#1822 item 6) for the server's OWN sake. Inherited by the launched Claude,
 * it would make an `npm install` run in the user's project skip
 * devDependencies. The strip keys on argv ({@link isTauriSidecar}), never on
 * the inherited `TANDEM_TAURI_SIDECAR`, so an npm `tandem` keeps the user's
 * own `NODE_ENV` untouched.
 *
 * A copy, never a mutation of `process.env` — this server still needs the
 * data-dir variables for its own `resolveAppDataDir()`, and the token.
 *
 * On Windows the match ignores case. Win32 looks a variable up without regard
 * to case, so a `tandem_auth_token` set in the user's own environment is read
 * as `TANDEM_AUTH_TOKEN` (and a later set of that name may keep the existing
 * spelling), while `{ ...process.env }` copies each name as it was spelled. An
 * exact-case delete would leave that copy in the launched Claude's environment.
 * Elsewhere names are case-sensitive, so only the exact names are removed.
 */
export function childEnv(
  base: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  const strip = new Set<string>([
    ...DESKTOP_ONLY_ENV_KEYS,
    ...TANDEM_SECRET_ENV_KEYS,
    ...SIDECAR_SIGNAL_ENV_KEYS,
  ]);
  if (isTauriSidecar(argv)) strip.add("NODE_ENV");
  const ignoreCase = platform === "win32";
  for (const key of Object.keys(env)) {
    if (strip.has(ignoreCase ? key.toUpperCase() : key)) delete env[key];
  }
  return env;
}

/**
 * Newline framer for a child's stdout/stderr.
 *
 * `data` events carry arbitrary byte-range chunks, not lines: a single
 * stream-json object routinely arrives split across two events, and two small
 * objects routinely arrive glued into one. Parsing a raw chunk therefore
 * fails, unpredictably, under exactly the load that matters.
 *
 * Callers MUST feed this pre-decoded strings (`stream.setEncoding("utf8")`),
 * never `chunk.toString()` — a multi-byte character straddling a chunk
 * boundary is corrupted by per-chunk decoding, and the corruption survives
 * reassembly here.
 *
 * `flush()` emits any trailing partial line, for the case where the stream
 * ends without a final newline. Exported for unit testing.
 */
export function createLineFramer(onLine: (line: string) => void): {
  push(text: string): void;
  flush(): void;
} {
  let buffer = "";
  return {
    push(text: string): void {
      buffer += text;
      const parts = buffer.split("\n");
      // The last element is either "" (chunk ended on a newline) or a partial
      // line still awaiting its terminator — carry it to the next push.
      buffer = parts.pop() ?? "";
      for (const line of parts) onLine(line);
    },
    flush(): void {
      const rest = buffer;
      buffer = "";
      if (rest) onLine(rest);
    },
  };
}

export function createSupervisor(opts: SupervisorOpts): Supervisor {
  const subscribeToEvents = opts.subscribeToEvents ?? defaultSubscribeToEvents;
  const subscribeDuringGap = opts.subscribeDuringGap ?? defaultSubscribeDuringGap;
  const wakeLatchMs = opts.wakeLatchMs ?? WAKE_LATCH_MAX_MS;
  // The command and the usable probe are one reading (#2199): a probe that
  // could say "usable" while the spawn has nothing to run (or the reverse) is
  // the #1273 crash loop with a Restart that cannot help.
  const resolveCommand = opts.resolveClaudeCommand ?? (() => resolveClaudeLaunch().command);
  const probeCliUsable = opts.probeCliUsable ?? (() => resolveCommand() !== null);
  const reportDeliveryTrip = opts.reportDeliveryTrip ?? (() => {});
  const turnReceiptMs = opts.turnReceiptMs ?? TURN_RECEIPT_MS;
  const resumeConfirmMs = opts.resumeConfirmMs ?? RESUME_CONFIRM_MS;
  const backoffResetMs = opts.backoffResetMs ?? RESUME_CONFIRM_MS;
  const exitStreamDrainMs = opts.exitStreamDrainMs ?? EXIT_STREAM_DRAIN_MS;
  const restartBackoffs = opts.restartBackoffsMs?.length
    ? opts.restartBackoffsMs
    : RESTART_BACKOFFS_MS;
  const decideRefusal = opts.aiRefusal ?? aiRefusal;
  const getBoundMcpAddress = opts.getBoundMcpAddress ?? (() => null);
  const storeLockHeld = opts.storeLockHeld ?? isStoreLockHeld;
  const runFileAcl = opts.runFileAcl ?? realRunFileAcl;
  const listInstalledPlugins = opts.listInstalledPlugins ?? listInstalledTandemPluginKeys;
  /** The boot sweep runs once per supervisor (R1.9). */
  let runFilesSwept = false;
  /** Run-file deletions still in flight (#2358 PR 3a review, item 9). A
   * spawn's teardown deletes without waiting; `stop()` (shutdown) awaits these
   * so a normal quit leaves no run file, and no dead handle, on disk. */
  const pendingRunFileDeletes = new Set<Promise<void>>();
  function deleteRunFileTracked(file: string): void {
    const p = deleteRunFile(file).finally(() => pendingRunFileDeletes.delete(p));
    pendingRunFileDeletes.add(p);
  }
  const readSettings = opts.readSettings ?? (() => readLauncherSettings(opts.integrationsBase));
  const idleMinuteMs = opts.idleMinuteMs ?? 60_000;
  const subscribeDuringStandby = opts.subscribeDuringStandby ?? defaultSubscribeDuringGap;
  const otherAiAttached = opts.otherAiAttached ?? (() => false);
  const greetingMarker = opts.greeting ?? { isOwed: () => false, markDone: async () => {} };
  const greetingWindowMs = opts.greetingWindowMs ?? GREETING_REPLY_WINDOW_MS;
  const bindWindowMs = opts.bindWindowMs ?? BIND_WINDOW_MS;
  const presenceSettleMs = opts.presenceSettleMs ?? PRESENCE_SETTLE_MS;
  /** Guard 1 of #1123 A2, read live; a throw reads as not held. */
  function localHeld(): boolean {
    try {
      return opts.localPeriod?.held() === true;
    } catch {
      return false;
    }
  }
  /**
   * The automatic starts the local period held (#1123 A2, R4.1), run once at
   * the user's switch back (R5.1) and turned into the `awaiting-start`
   * standby by an unasked one (R5.4). Cleared by every spawn.
   */
  const heldStarts = new Set<HeldStart>();
  /** The standby now set was set by a local-period hold, not by the user or
   *  the start mode — so a setup Apply, which is honoured like Start (R4.1),
   *  does not read it as a choice to hold. Cleared with the standby. */
  let standbyByLocalPeriod = false;
  /** Bumped by every switch of who answers chat, so a start queued at the
   *  user's switch back can tell that a later switch happened while it waited
   *  for the op lock (review item 5). */
  let localSwitchCount = 0;
  /**
   * Why Tandem's Claude is not running when nothing went wrong (#2195), or
   * undefined. Set by `stopByChoice` and by a start the settings held back;
   * cleared by every spawn, beside `lastError`.
   */
  let standby: LauncherStandby | undefined;
  /**
   * The last settings read (or write) that was not a fallback, or null before
   * the first. A later read that fails reuses it rather than the fallback: the
   * file being unreadable for a moment says nothing about what the user chose,
   * and the fallback's `on-click` would otherwise leave a crashed `auto` Claude
   * down, or its `always` would cancel an idle lifetime. Only a read with
   * nothing to fall back on — the first one, at boot — takes the fallback.
   */
  let lastGoodSettings: LauncherSettings | null = null;
  /**
   * The licence refusal that left the launcher down, or null. Authoritative
   * on its own, even when `lastError` holds another code (see
   * `recordLicenceRefusal`). Cleared by a spawn and by `resumeAfterLicence`.
   */
  let lastRefusal: AiRefusal | null = null;
  let child: ChildProcess | null = null;
  /** The last process to become `child`. Unlike `child`, never nulled by an
   * exit, so an exit verdict that waited for its streams (#2358 S2) can tell
   * whether another spawn started in the meantime. */
  let latestSpawned: ChildProcess | null = null;
  /** The current spawn's exit verdict still waiting for its streams to end
   * (#2358 S2; a superseded spawn's never takes this slot),
   * settled when it has run. `buildPlan` awaits it before reading the saved
   * session, so the next spawn never resumes a session that verdict clears.
   * Bounded by `exitStreamDrainMs`. */
  let pendingExitVerdict: Promise<void> | null = null;
  let currentCwd: string | undefined;
  let currentSessionId: string | undefined;
  /** Wall-clock start of the current spawn. Lets the status route tell this
   * child's MCP connection from a previous one resumed under the same UUID. */
  let currentSpawnedAt: number | undefined;
  let currentResuming = false;
  /** See `SpawnPlan.workingDirectoryIgnored`. Set per spawn in `spawnOnce`. */
  let lastSpawnIgnoredWorkingDirectory: WorkingDirectoryIgnored | undefined;
  let stopRequested = false;
  /**
   * True only while the most recent stop was the public `stop()` — the user
   * turning Claude off — as opposed to the `stopInternal` that `relaunch` /
   * `startFresh` run on their way to a new spawn (#1866).
   *
   * Distinct from `stopRequested` on purpose: that flag is raised by EVERY
   * stop, including the recovery ones, and a recovery restart must carry an
   * owed wake (dropping it there is #1866's own symptom). Each spawn latches
   * this at teardown (`carryOwedWake`), so a later `start()` lowering it cannot
   * resurrect a wake a user stop already discarded.
   */
  let userStopped = false;
  /**
   * Bumped by every `stopInternal`, so both a user `stop()` and a
   * `relaunch`/`startFresh` advance it (#2125). An unlocked restart compares it
   * across its awaits to learn that a stop or relaunch passed through while it
   * was suspended. `stopRequested` cannot answer that: `respawn` raises it and
   * then lowers it again before its own spawn, so a restart that slept across
   * a relaunch reads it as never having been raised.
   */
  let stopEpoch = 0;
  let restartIndex = 0;
  /** Starts and relaunches in progress, for `restartPending` (#2180). A count,
   * because an unlocked crash restart can overlap a locked `start()`. */
  let launching = 0;
  /** The last plan's answer to "is there a launchable claude-code entry?"
   * (#2180). `undefined` until a plan has been built. Written only by
   * `buildPlan`, so a status poll never reads the integrations store. */
  let configured: boolean | undefined;
  /** When the current spawn was ended for refusing turns, if it was. Cleared
   * at each spawn. See `DELIVERY_KILL_EXIT_GRACE_MS`. */
  let deliveryKillAt: number | undefined;
  let restartTimer: NodeJS.Timeout | null = null;
  /** Confirmation timer for the active spawn. Set in spawnOnce, cancelled in
   * stopInternal and the exit handler. Module-scoped so stopInternal can
   * cancel it if the user-stops the process before it confirms. */
  let confirmTimer: NodeJS.Timeout | null = null;
  /** Consecutive resumes of `sessionId` that died unconfirmed by a non-zero
   * exit that was neither an intentional kill of ours (fault kills count) nor
   * explained by the no-conversation message, whatever the code
   * (`isUncommandedResumeDeath`). Feeds
   * `shouldClearSession`'s one-retry allowance. Reset by a confirmed resume of
   * that id, by a fresh spawn, when the session is cleared, and by an explicit
   * user Start or Restart (`resetCrashAllowance`), so only back-to-back
   * automatic retries count as consecutive. In memory only: a Tandem restart
   * is a human-paced retry, not the loop this bounds. */
  let uncommandedDeaths: { sessionId: string; count: number } | null = null;
  /** Reapers the supervisor ended on purpose (`commandKill`). Read by the exit
   * handler as `shouldClearSession`'s `commandedKill`. */
  const commandedKills = new WeakSet<ChildProcess>();
  /** Send an INTENTIONAL kill: recorded first, and only while the reaper has not
   * exited, so an exit that already happened is never read as ours. Throws as
   * `kill` does; callers keep their own try/catch. Fault kills do not come
   * here — see `shouldClearSession`'s `commandedKill`. */
  function commandKill(c: ChildProcess, sig: NodeJS.Signals): void {
    if (c.exitCode === null && c.signalCode === null) commandedKills.add(c);
    c.kill(sig);
  }
  /** An explicit user Start or Restart: earlier crashes no longer count toward
   * the one-retry allowance. */
  function resetCrashAllowance(): void {
    uncommandedDeaths = null;
  }
  /**
   * Teardown for the active spawn's event subscription, paired with the handle
   * it belongs to.
   *
   * Module-scoped for the same reason `confirmTimer` is: `stopInternal` has to
   * be able to release it. Relying on the child's `exit` event alone is not
   * enough — `stopInternal`'s escalation path can give up on a reaper that
   * survives SIGKILL, log "abandoning handle", and null `child` while that
   * process is still alive and its `exit` never fires. The subscription would
   * then outlive the supervisor's own belief that anything is running, keep
   * writing wake turns into a process Tandem no longer controls, and be joined
   * by a second subscription on the next start — once per occurrence, unbounded.
   *
   * Paired with `spawned` rather than stored bare so a late release from a
   * superseded spawn cannot detach the subscription of the one that replaced it.
   */
  let activeTurnDelivery: {
    spawned: ChildProcess;
    teardown: () => void;
    /** This spawn's `turnInFlight` — read by `status()` as `busy`. */
    isBusy: () => boolean;
    /** Replace this spawn's idle limit and restart its clock (#2195). */
    setIdlePolicy: (ms: number | null) => void;
    /** Drop this spawn's owed wake (#1123 A2: the local period's switches). */
    clearOwedWakes: () => void;
    /** This spawn's run-state record (#2358 PR 3b-1), or null flag off. */
    record: SpawnRecord | null;
    /** Wake this spawn as an event's wake does, minus the event filter
     *  (#2358 PR 3b-2a, R1.1). Only `requestWake` calls it, flag on. */
    requestWake: () => void;
    /** See `Supervisor.wokenAt` (#2358 PR 3b-2e2): this spawn's half. */
    wokenAt: () => number | null;
  } | null = null;

  /** Release the active spawn's subscription, whatever state its process is in.
   * Idempotent — the `exit` handler normally gets here first. */
  function releaseTurnDelivery(): void {
    activeTurnDelivery?.teardown();
    activeTurnDelivery = null;
  }

  /**
   * A wake was owed when the last spawn died, and no turn has carried it yet.
   *
   * Survives across spawns deliberately. Without it: a fresh spawn's bootstrap
   * turn is in flight, the user comments (so `pendingWake` is set), Claude
   * crashes, and the restart resumes — `writeSavedSession` persisted the id
   * before the process proved stable, so `buildPlan` returns `resuming: true`
   * and the resumed path sends NO bootstrap turn. The comment would then sit
   * unannounced until some unrelated later event happened to wake the session.
   *
   * Three things raise it (#2181): a wake still pending on a spawn at its
   * teardown, a turn left unanswered by a spawn the supervisor itself killed,
   * and the gap watch (`gapUnsubscribe`) catching an event while no spawn is
   * subscribed.
   */
  let wakeOwedAcrossSpawns = false;
  /** Bumped by every user `stop()`. A spawn records it at teardown, so a
   * failed-write callback that lands after a LATER stop cannot re-raise the
   * `wakeOwedAcrossSpawns` that stop cleared (#1866). */
  let userStopCount = 0;

  /**
   * The gap watch (#2181): unsubscribe fn while armed, else null.
   *
   * Each spawn's own subscription lives from `spawnOnce` to its teardown, so
   * between one spawn's teardown and the next spawn's subscribe — a restart
   * backoff, a relaunch, a tripped breaker waiting for the user's Restart, the
   * boot `buildPlan` — an event reached no supervisor callback at all. A
   * resumed spawn writes no bootstrap turn, so a chat sent then sat unread
   * while the pill already said Claude was back. The watch covers that window
   * by recording the owed wake in `wakeOwedAcrossSpawns`, which the next spawn
   * already discharges (bootstrap when fresh, a wake turn when resumed).
   *
   * Armed at a carrying teardown and by `startInternal`/`respawn`; disarmed by
   * the next spawn's subscribe and by a user `stop()`, which carries nothing
   * (#1866). Events while the user has stopped Claude are therefore still not
   * owed — the watch is not a replacement for that decision.
   */
  let gapUnsubscribe: (() => void) | null = null;

  function armGapWatch(): void {
    if (gapUnsubscribe) return;
    gapUnsubscribe = subscribeDuringGap((event) => {
      if (isWakeWorthy(event)) wakeOwedAcrossSpawns = true;
    });
  }

  function disarmGapWatch(): void {
    gapUnsubscribe?.();
    gapUnsubscribe = null;
  }

  /** The Claude session ids of every child this supervisor has spawned, kept
   * across their stops, so `otherAiAttached` can tell their leftover MCP
   * entries from another AI's (#2196). A start-fresh changes the id, and the
   * replaced child's entry still looks live for a minute. */
  const ownChildSessionIds = new Set<string>();
  /** Raised synchronously by the public `stop()` — shutdown — and lowered by
   * `start()`. While up, no message starts Claude, whatever lands on the lock
   * after it — including an Off that re-arms the standby watch (#2196). */
  let shuttingDown = false;
  /** Bumped with `shuttingDown` by every `stop()` (#2358 PR 3a, Ruling M):
   * the relaunch path re-checks "a shutdown began during this relaunch" by
   * comparing it with its value at `stopAndSpawn`'s entry, so a relaunch after
   * an earlier `stop()` is unchanged. */
  let shutdownCount = 0;
  /** The boot found the v1.0 walkthrough owed (#2198), whatever the start
   * mode: an `awaiting-start` standby is then the walkthrough's to release, if
   * the mode is automatic by the time the user confirms. Cleared by the first
   * `startAfterSetup`, which is the confirm (Keep or Apply). */
  let walkthroughHold = false;

  /**
   * The one-time greeting in this process (#2197), or null before one is
   * written. `pending` from the moment the turn is written; `answered` once a
   * `tandem_reply` from this supervisor's own child lands (and the marker is
   * then marked done);
   * `unanswered` if the turn ends, or its child exits, with no message. A
   * later reply from the child in this process still counts as `answered`:
   * the user has heard from Tandem's Claude, and the note should go. A
   * process greets at most once successfully (`greetedThisProcess`), so a
   * marker write that failed cannot greet again on the next spawn. Never in
   * Solo (`greetingHeldBySolo`): that spawn's first turn is the ordinary one,
   * and the greeting stays owed.
   */
  let greeting: {
    phase: "pending" | "answered" | "unanswered";
    sentAt: number;
    /** The user's chat when the turn was written (#2227), or null when it
     * could not be read — which never tags a reply as the greeting. */
    userChatAtStart: { ids: ReadonlySet<string>; unread: boolean } | null;
  } | null = null;
  let greetedThisProcess = false;
  /** A greeting turn's child crashed before the turn ended: no further greeting
   * in this process, so a crash loop cannot re-send it on every restart. The
   * next Tandem launch tries again (the marker is still owed). */
  let greetingCrashedThisProcess = false;
  /** Spend the greeting: never again in this process, and `done` on disk.
   * Idempotent — a turn's end and its reply can both get here. */
  function spendGreeting(): void {
    if (greetedThisProcess) return;
    greetedThisProcess = true;
    greetingMarker.markDone().catch((err: unknown) => {
      console.error("[Launcher] Could not record that the greeting was sent:", err);
    });
  }
  /**
   * Whether a reply came from this supervisor's own child, for both greeting
   * checks below. Ownership off: a reply carrying another session's id is that
   * session's, not the greeting; one with no id is counted (the header is
   * optional, and a child that never sends it must not owe its greeting on
   * every spawn). Ownership on (#2358 PR 3b-2c; ownership design §7.3): only a
   * reply on the transport bound to the current spawn counts — `bound`, which
   * `tandem_reply` passes and a `/api/channel-reply` reply passes false — and
   * the session id never does. A missing `bound` is not bound.
   */
  function isOwnChildReply(sessionId: string | undefined, bound: boolean | undefined): boolean {
    if (ownershipEnabled()) return bound === true;
    return sessionId === undefined || isOwnChildSession(sessionId);
  }
  const unsubscribeTandemReply = (opts.subscribeTandemReply ?? (() => () => {}))(
    (sessionId, bound) => {
      if (greeting === null || greeting.phase === "answered") return;
      if (!isOwnChildReply(sessionId, bound)) return;
      greeting.phase = "answered";
      unsubscribeTandemReply();
      spendGreeting();
    },
  );

  /** `opts.userChatSnapshot`, with a throw or an absent seam read as null. */
  function readUserChat(): { ids: ReadonlySet<string>; unread: boolean } | null {
    try {
      return opts.userChatSnapshot?.() ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Is this reply the one-time hello (#2227)? A pure read, asked by
   * `tandem_reply` synchronously right before it appends, so the answer can
   * tag the chat row. True only when ALL hold:
   *
   * - This process's greeting turn is in flight (`pending`). The first reply
   *   flips it to `answered` (through `subscribeTandemReply`, in the same
   *   synchronous stretch as the append), and the turn's `result` to
   *   `unanswered`, so at most the FIRST reply is ever tagged.
   * - The reply is the supervisor's own child's (`isOwnChildReply`; with
   *   ownership on, the bound transport's, #2358 PR 3b-2c — the rest of this
   *   item is the dark rule). One with no session id counts,
   *   as it does for `answered` above: the direct-HTTP entry `tandem setup`
   *   wrote before #2358 PR 2b sends no `X-Claude-Session-Id`, and an entry
   *   the boot sweep has not switched yet still is one, so requiring an id
   *   would make this do nothing for those users. Through the bridge entry
   *   setup writes now, every reply carries an id and this is exact
   *   (`tests/server/launcher/setup-entry-session-id.test.ts`). A
   *   hand-launched Claude replying with no id during the greeting turn would
   *   read "ready" — wording only.
   * - It answers nothing: no `replyTo`, not an `inProgress` ack.
   * - No user chat was waiting when the turn was written, and none arrived
   *   since. Either way the reply may be an answer, which must still read
   *   "Claude replied".
   */
  function classifyGreetingReply(query: {
    sessionId: string | undefined;
    replyTo: string | undefined;
    inProgress: boolean | undefined;
    bound?: boolean;
  }): boolean {
    if (greeting === null || greeting.phase !== "pending") return false;
    if (!isOwnChildReply(query.sessionId, query.bound)) return false;
    if (query.replyTo !== undefined || query.inProgress === true) return false;
    const atStart = greeting.userChatAtStart;
    if (atStart === null || atStart.unread) return false;
    const now = readUserChat();
    if (now === null) return false;
    for (const id of now.ids) if (!atStart.ids.has(id)) return false;
    return true;
  }
  // Registered for the supervisor's lifetime, like the reply subscription above.
  opts.registerGreetingReplyClassifier?.(classifyGreetingReply);

  /** `opts.walkthroughPending`, read at boot; a throw reads as not owed. */
  function walkthroughOwedAtBoot(): boolean {
    try {
      return opts.walkthroughPending?.() === true;
    } catch {
      return false;
    }
  }

  /** Case-folded, as the MCP registry compares Claude session ids: a UUID
   * may round-trip through the session file in either case. */
  function isOwnChildSession(sessionId: string): boolean {
    const key = sessionId.toLowerCase();
    for (const id of ownChildSessionIds) if (id.toLowerCase() === key) return true;
    return false;
  }

  /** The own-spawn seam's spawn read (#2358 PR 3b-2b3a; see `Supervisor`). */
  function ownSpawn(): { n: number; sessionId: string } | null {
    const rec = latestRecord;
    if (child === null || rec === null || rec.tornDown || currentSessionId === undefined) {
      return null;
    }
    return { n: rec.n, sessionId: currentSessionId };
  }

  /** Read the marker; any failure reads as not owed (see `greeting.ts`). In
   * Solo, or a mode that cannot be read, the greeting waits (and stays owed). */
  function greetingOwedNow(): boolean {
    if (greetedThisProcess || greetingCrashedThisProcess) return false;
    // No greeting while a local model answers chat (#1123 A2, R4.3): it stays
    // owed, as in Solo, for a later spawn.
    if (localHeld()) return false;
    try {
      if (opts.greetingHeldBySolo?.() === true) return false;
    } catch {
      return false;
    }
    try {
      return greetingMarker.isOwed();
    } catch {
      return false;
    }
  }

  /** The hello was asked for and has not reached the chat: its turn ended
   * without a message, or the window passed. */
  function greetingLate(): boolean {
    // A standby is the user's choice (or idle): nothing for the note to fix.
    if (greeting === null || standby !== undefined) return false;
    if (greeting.phase === "unanswered") return true;
    return greeting.phase === "pending" && Date.now() - greeting.sentAt >= greetingWindowMs;
  }

  /**
   * The standby watch (#2196): unsubscribe fn while armed, else null. Armed
   * exactly while `standby` is set — `setStandby` is the only writer of both —
   * so a chat message (or a user reply on Claude's thread, `isStartWorthy`)
   * reaching a Claude that is off, idle-stopped or waiting for its first Start
   * starts it.
   *
   * The owed wake is recorded SYNCHRONOUSLY here, before `startForMessage`
   * queues on the op lock: if another start (the user's Start, a relaunch)
   * holds the lock and wins, its spawn still owes this message a wake turn.
   * Recording it inside the locked body would lose the message to that race.
   * In `off` this is the one thing that may set `wakeOwedAcrossSpawns`
   * (#1866): the gap watch is disarmed there, and this message is owed only
   * because it is starting Claude to answer it.
   *
   * Not with another AI attached: the user's own AI answers, and starting a
   * second one would be work nobody asked for.
   */
  let standbyUnsubscribe: (() => void) | null = null;
  /** A message's start — the pass today's arm owes — is queued on the op lock
   * or running (#2196). One at a time: a burst records its owed wake and
   * leaves the queued start to answer it. Counts toward `restartPending`, so
   * the status reads "Starting" from the moment the message lands rather than
   * once the lock frees up. Raised only by the standby watch, as it queues
   * that pass, and lowered only by that pass's own `finally` (#2358 PR
   * 3b-2b1a, R3.2): a start-or-wake pass never reads or lowers it, so a chat
   * reads as Starting until its own pass ends, whatever ran before it. */
  let messageStartQueued = false;
  /**
   * Start passes queued on the op lock or running, whoever queued them
   * (#2358 PR 3b-2b1a, R3.3; a count, where 3b-2a had one flag). Raised as
   * `startForMessage` queues, lowered in its `finally`. Read only by
   * `startOrWake`, which joins any queued or running pass, and by the
   * `finally`'s re-queue, which runs only when no other pass is queued. Flag
   * off both readers are unreached (`startOrWake` returns first, and the
   * re-queue reads `startOrWakeOwed` first, never raised there), and it is
   * at most 1, since only the standby watch queues a pass and only one of
   * its passes exists at a time. Bound: two, and when two are in flight
   * they are a start-or-wake-only pass then the chat's (a new pass is queued
   * only at a count of 0, or by the watch while no pass of its own exists).
   */
  let passesQueued = 0;
  /**
   * Start-or-wake owes a pass (#2358 PR 3b-2a). Written only by
   * `startOrWake`, which does nothing flag off, so it is never raised there.
   * The next pass to reach its locked body reads and clears it, whichever
   * queued that pass (a call that finds a chat's pass queued joins it);
   * raised again while passes are in flight, the last of them to end queues
   * exactly one more (R2.7; 3b-2b1a, R3.3). Never cleared by anything else,
   * and never read but by the pass: only `startOrWake` raises it, and only
   * after its own licence, Off and shutdown checks.
   */
  let startOrWakeOwed = false;
  /** The cause of the latest `startOrWake` that joined a pass, for the pass's
   *  log line only (R2.1). */
  let startOrWakeCause: StartOrWakeCause | "other" | undefined;
  /** Start passes that reached the lock, flag on only: test diagnostics. */
  let startPasses = 0;

  /**
   * A follow-up that is start-worthy only through `threadAnswered` (#2360 PR
   * B; Bryan's Q6, ownership on only: dark the field is never set) and that is
   * not work for Tandem's Claude: its thread's answer may be another
   * session's, on a document another session holds, where a start would be
   * handed nothing. Such an event takes today's start arm only when the
   * waiting decision (`tandemWorkWaiting`, synchronous) says Tandem's Claude
   * has work; otherwise it falls through to start-or-wake, which decides the
   * same way at its pass. A reply on Claude's own annotation and chat keep
   * master's arm. Asked only of an event `isStartWorthy` passed, so a user
   * reply whose parent is not Claude's here is one carrying `threadAnswered`.
   */
  function followUpNotOurs(event: TandemEvent): boolean {
    return (
      event.type === "annotation:reply" &&
      event.payload.parentAuthor !== "claude" &&
      !workIsWaiting()
    );
  }

  /** Is an AI other than Tandem's own last child live? */
  function anotherAiOn(): boolean {
    return otherAiAttached(ownChildSessionIds);
  }

  function setStandby(next: LauncherStandby | undefined): void {
    standby = next;
    markPresenceDirty();
    standbyByLocalPeriod = false;
    if (next === undefined) {
      standbyUnsubscribe?.();
      standbyUnsubscribe = null;
      return;
    }
    if (standbyUnsubscribe) return;
    standbyUnsubscribe = subscribeDuringStandby((event) => {
      // `standby` is re-read although the watch is armed only while it is set:
      // a fan-out already in progress can still reach a callback that an
      // earlier subscriber's handler unsubscribed.
      // Never beside a tripped breaker: a chat is not a decision to retry a
      // Claude that kept crashing, and a message start must not leave the
      // breaker tripped under a running child either (a later crash would then
      // get no restart and no diagnosis). Start, which resets it, is the way.
      if (standby === undefined || breakerTripped) return;
      if (!isStartWorthy(event) || anotherAiOn() || followUpNotOurs(event)) {
        // The widened arm (#2358 PR 3b-2b2), flag on only: what today's rule
        // declines is handed to start-or-wake, which drops it at Off or a
        // licence refusal and starts or wakes only for work waiting for
        // Tandem's Claude, whether or not another AI is on (design §8.3,
        // §8.4). Flag off this returns exactly as master did.
        if (ownershipEnabled() && isOwnershipStartEvent(event)) startOrWake("user-annotation");
        return;
      }
      wakeOwedAcrossSpawns = true;
      // Coalesces only with a pass today's arm already owes, queued or
      // running. A pass only start-or-wake owes is not one (#2358 PR
      // 3b-2b1a, R3.1): the chat gets its own pass, queued now, behind every
      // lock operation queued before it, as on master.
      if (messageStartQueued) return;
      messageStartQueued = true;
      markFactsDirty();
      // `startForMessage` catches what it can; this catches the rest, because
      // an unhandled rejection exits the server (#2125).
      startForMessage(true).catch((err: unknown) => {
        console.error("[Launcher] Starting Claude for a message failed:", err);
      });
    });
  }

  /** Start Tandem's Claude for a message that reached it in standby (#2196).
   * Never throws: it runs off the event fan-out, which has no caller to report
   * to, so a failure is left where the user can see it — `lastError`, or the
   * licence and not-configured states `respawn` already records.
   *
   * The start pass (#2358 PR 3b-2a, 3b-2b1a). `owedByMessage` is fixed when
   * the pass is queued: true for the pass today's arm owes (the standby
   * watch's, Q), false for one only start-or-wake owes (P, flag on only).
   * Today's arm is decided only by its own pass, at the lock position the
   * chat's acceptance gave it, never by P (R3.2). Start-or-wake
   * (`startOrWakeOwed`) joins whichever pass reads it first; its share runs
   * only when today's arm did not start. */
  async function startForMessage(owedByMessage: boolean): Promise<void> {
    passesQueued += 1;
    markFactsDirty();
    await withLock(async () => {
      // What start-or-wake owes is consumed here, at the pass's read (R2.7).
      // Flag off it is never raised, so the pass below is master's.
      const owedByStartOrWake = startOrWakeOwed;
      startOrWakeOwed = false;
      if (ownershipEnabled()) startPasses += 1;
      // Re-checked under the lock: the user's own Start, a shutdown or another
      // AI attaching may all have landed while this waited. Flag off
      // `owedByMessage` is always true (the watch is the only queuer), as
      // master's `messageStartQueued` always was here.
      if (
        !owedByMessage ||
        shuttingDown ||
        standby === undefined ||
        breakerTripped ||
        isAlive() ||
        anotherAiOn()
      ) {
        if (owedByStartOrWake) await startOrWakeStep();
        return;
      }
      console.error("[Launcher] A message arrived while Claude was stopped — starting it");
      // Owed again here, not only in the watch: a Turn off that took the lock
      // between the message and this start cleared it (#1866), and this start
      // still exists only to answer that message.
      wakeOwedAcrossSpawns = true;
      try {
        const result = await respawn(undefined, undefined, {
          clearSession: false,
          byMessage: true,
        });
        if (!result.spawned) {
          console.error(`[Launcher] Could not start Claude for the message: ${result.why}`);
        }
      } catch (err) {
        recordStartThrow(err, "Could not start Claude for the message");
      }
    }).finally(() => {
      // Only today's arm's own pass lowers its pending state (R3.2): a chat
      // accepted while this pass ran was coalesced into it, and its wake was
      // owed synchronously by the watch, so it is cleared, not re-queued. A
      // start-or-wake-only pass leaves it alone: a chat's pass queued behind
      // this one still reads as Starting.
      if (owedByMessage) messageStartQueued = false;
      passesQueued -= 1;
      markFactsDirty();
      // Start-or-wake raised again while passes were in flight: exactly one
      // more pass, queued by the last of them to end (R2.7, R3.3). A pass
      // still queued reads it first. Never raised flag off.
      if (startOrWakeOwed && passesQueued === 0) queueStartPass();
    });
  }

  /** Queue a pass only start-or-wake owes. Ends in a catch: nothing awaits it
   *  (#2125). */
  function queueStartPass(): void {
    startForMessage(false).catch((err: unknown) => {
      console.error(`[Launcher] The start pass failed: ${errorName(err)}`);
    });
  }

  /** The waiting decision, total: absent or throwing reads as nothing
   *  waiting (R2.9). */
  function workIsWaiting(): boolean {
    try {
      return opts.workWaiting?.() === true;
    } catch (err) {
      console.error(
        `[Launcher] The waiting decision threw (read as nothing waiting): ${errorName(err)}`,
      );
      return false;
    }
  }

  /**
   * Start-or-wake's share of a pass (#2358 PR 3b-2a, R2.4-R2.6), under the op
   * lock, after today's arm declined (or did not owe the pass). Flag on only:
   * `startOrWakeOwed` is never raised flag off. Never starts past another AI
   * while the live standby is Off or nothing is waiting.
   */
  async function startOrWakeStep(): Promise<void> {
    const cause = startOrWakeCause ?? "document";
    // Waiting first: nothing waiting, nothing is woken or started (R2.4).
    if (!workIsWaiting()) return;
    // A live child is woken, never started (R1 applies its own refusals) —
    // unless shutdown has begun since the call: its stop is queued behind
    // this pass and would kill the child the wake was written to.
    if (isAlive()) {
      if (!shuttingDown) requestWake();
      return;
    }
    // No standby: a restart is pending or under way, or nothing is (R2.5).
    // Only a pending restart timer (breaker not tripped) is owed the wake;
    // its spawn writes it. `launching > 0` and a delivery-killed child whose
    // exit has not landed owe nothing: the next bind's take-back covers them.
    if (standby === undefined) {
      if (restartTimer !== null && !breakerTripped) wakeOwedAcrossSpawns = true;
      return;
    }
    // The live standby, read here (design §8.1): Off is Off, whoever else is
    // attached. Another AI being on does not stop this start (R2.4).
    if (standby === "off" || shuttingDown || breakerTripped) return;
    console.error(`[Launcher] Work is waiting for Tandem's Claude (${cause}) — trying to start it`);
    // Owed after the guard, as `startForMessage` does: a start refused in
    // `respawn` keeps it, and licence activation writes it (R2.6).
    wakeOwedAcrossSpawns = true;
    try {
      // Held by a local period as `work`, not `message` (#2358 piece 36): the
      // switch back decides it by its own rule.
      const result = await respawn(undefined, undefined, {
        clearSession: false,
        byMessage: true,
        heldAs: "work",
      });
      if (!result.spawned) {
        console.error(`[Launcher] Could not start Claude for waiting work: ${result.why}`);
      }
    } catch (err) {
      recordStartThrow(err, "Could not start Claude for waiting work");
    }
  }

  /**
   * See `Supervisor.startOrWake` (#2358 PR 3b-2a, R2.1, R2.2, R2.12). Dropped
   * at the call — nothing recorded, no pass — flag off, during shutdown, when
   * the live standby is Off, or when the licence refuses (a licence activated
   * later therefore starts nothing for it). Otherwise it joins any pass
   * queued or running (a chat's own pass included, 3b-2b1a R3.3), queuing
   * one only when none is: a burst is one pass.
   */
  function startOrWake(cause: StartOrWakeCause): void {
    try {
      if (!ownershipEnabled()) return;
      if (shuttingDown || standby === "off") return;
      if (decideRefusal() !== null) return;
      startOrWakeOwed = true;
      startOrWakeCause = START_OR_WAKE_CAUSES.has(cause) ? cause : "other";
      if (passesQueued > 0) return;
      console.error(`[Launcher] Start-or-wake queued (${startOrWakeCause})`);
      queueStartPass();
    } catch (err) {
      console.error(`[Launcher] Start-or-wake failed (dropped): ${errorName(err)}`);
    }
  }

  /**
   * See `Supervisor.requestWake` (#2358 PR 3b-2a, R1). A live child only
   * (R1.4); the spawn's writer then checks the licence (R1.2) and its own
   * local-period guard (R1.3: this does not go through the event queue, which
   * is what withholds an event's wake there). The wake itself is the spawn's:
   * one now when idle, one follow-up after the running turn's `result`
   * otherwise, owed on that spawn when the write cannot be attempted (R1.1).
   *
   * It does NOT ask the waiting decision and is not Solo-gated: every caller
   * owes that screen first (design §8.5, where Solo protection lives). The
   * start pass asks it before calling here; ownership's take-back asks
   * `tandemWorkWaiting` (#2358 PR 3b-2b4b).
   */
  function requestWake(): void {
    try {
      if (!ownershipEnabled()) return;
      if (!isAlive()) return;
      activeTurnDelivery?.requestWake();
    } catch (err) {
      console.error(`[Launcher] Wake request failed (dropped): ${errorName(err)}`);
    }
  }

  /**
   * The last session answered "Not logged in" (#1780), so the next spawn owes
   * it a turn, whether or not any wake is owed.
   *
   * Needed because Check again is a relaunch, and the trip's SIGTERM keeps the
   * saved session (`shouldClearSession` keeps it on a kill the supervisor sent:
   * `code` null, or the reaper's relayed `128 + signum`, 143 on Linux), so the relaunch
   * RESUMES — and a resumed spawn writes no turn, while the CLI is silent until
   * it gets one. Without this, Check again could never learn the user has since
   * signed in.
   *
   * Set only by the sign-in trip; cleared only by a `result` that is not a
   * sign-in refusal. Deliberately untouched by `stop()`, `stopInternal` and
   * `respawn`: a stop between the trip and Check again must not disarm it.
   *
   * Mirrored into the saved session file (`persistLoginRecheck`) and read back
   * by `buildPlan`, because this closure does not outlive Tandem: quit before
   * signing in, and the next launch's supervisor would otherwise resume the
   * kept session with the flag false, write nothing, and read as ready with no
   * sign-in prompt until some unrelated wake finally drew the refusal.
   */
  let loginRecheckOwed = false;

  /** Circuit-breaker timestamps of recent restart attempts. */
  let recentAttempts: number[] = [];
  /** True once the breaker has tripped — supervisor refuses further restarts. */
  let breakerTripped = false;
  /**
   * Consecutive spawns this supervisor ended because the child stopped
   * accepting turns (#1868). No time window, unlike `recentAttempts`: 3 means
   * the same failure on three successive children, however slowly they came.
   * Reset only by a `result` envelope (proof of healthy delivery) or a user
   * relaunch/startFresh.
   */
  let deliveryKillStreak = 0;
  const DELIVERY_KILL_LIMIT = 3;
  /** Serializes start / stop / relaunch so concurrent callers don't race the
   * child handle. Each public method takes this lock; reentrant calls within
   * the same task chain (e.g. relaunch → stop → spawn) sequence naturally
   * because relaunch awaits stop before chaining. */
  let opLock: Promise<void> = Promise.resolve();
  /** Last fatal error message — surfaced via status() when running=false. */
  let lastError: LauncherErrorCode | undefined;
  /** The current child's last API error was a 403 (`accessErrorOf`), and no
   * turn has succeeded since. Not a `lastError`: that is a stopped Claude's
   * diagnosis, and this one keeps running. Cleared by every spawn. */
  let accessDenied = false;
  function withLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = opLock.then(fn, fn);
    opLock = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  // --- Tandem's Claude's run state (#2358 PR 3b-1) -------------
  //
  // Computed here and consumed by nothing yet (3b-2 is its first reader).
  // Every write below is flag-on only: flag off no spawn record exists, no
  // timer is armed, nothing is recomputed, announced or logged, and each
  // setter is exactly its assignment.

  /** One writer per field presence reads (R2.9, pinned in
   *  `ownership-source-pins.test.ts`): each is assigned only inside its setter,
   *  except `status()`'s `cli-unusable` clear (Ruling H). */
  function setLastError(next: LauncherErrorCode | undefined): void {
    lastError = next;
    markPresenceDirty();
  }
  function setBreakerTripped(next: boolean): void {
    breakerTripped = next;
    markPresenceDirty();
  }
  function setConfigured(next: boolean): void {
    configured = next;
    markPresenceDirty();
  }
  function setRestartTimer(next: NodeJS.Timeout | null): void {
    restartTimer = next;
    markPresenceDirty();
  }
  function setLaunching(next: number): void {
    launching = next;
    markPresenceDirty();
  }
  function setLastRunBound(next: boolean): void {
    lastRunBound = next;
    markPresenceDirty();
  }

  /** The latest spawn's run started (its first bind, R2.8) and it has not been
   *  judged failed to bind since (R1.5). False at boot. Nothing else moves it:
   *  Off, idle-stop, a crash-resume and a relaunch keep it (decision 7). */
  let lastRunBound = false;
  /** The latest run was judged failed to bind and no run has started since
   *  (#2358 PR 3b-2e1): what `status()` reports as `bindFailed`. Set only by
   *  `failBind` (so flag on only), cleared only by a run start. Unlike
   *  `lastRunBound`, false at boot, so a run not yet judged reports nothing. */
  let bindFailedLatch = false;
  /** `onFactsChanged` listeners (#2358 PR 5a-3), and whether a notice is queued. */
  const factsListeners = new Set<() => void>();
  let factsNotifyQueued = false;
  /** Every spawn that reached `child = spawned` (flag on), numbered in order. */
  let spawnRecordSeq = 0;
  /** The spawn record with the highest number: the latest spawn (Terms). */
  let latestRecord: SpawnRecord | null = null;
  /** 3a's spawn serial (`run.bind.serial`) → that spawn's record, so
   *  `onFirstBind` (created before the record) can reach it. Filled at
   *  `child = spawned`, dropped at the spawn's teardown. */
  const recordBySerial = new Map<number, SpawnRecord>();
  /** Amendment 3 (Rulings B, F3): set by a recompute that finds presence
   *  false because the breaker is tripped or an error stands with no restart
   *  underway; cleared only at a run start. */
  let presenceErrorLatch = false;
  /** The last value announced to subscribers (R2.7's `isPresent`). */
  let announcedPresent = false;
  let presenceRecomputeQueued = false;
  /** The 5-second settle (R2.4), or null. */
  let settleTimer: NodeJS.Timeout | null = null;
  /** The `needs-login` trip asked for its not-present at once (amendment 2,
   *  identified by its site). Read and cleared by the next recompute. */
  let tripAtOnce = false;
  /** Raised by `stop()` (shutdown), lowered only by a `start()` that began
   *  after the latest `stop()` (R2.3's shutdown rule). */
  let presenceSuppressed = false;
  let presenceRecomputes = 0;
  const presenceListeners = new Set<(present: boolean) => void>();
  const runStartListeners = new Set<() => void>();
  const spawnStartedListeners = new Set<(spawn: { n: number; sessionId: string }) => void>();
  const failedBindListeners = new Set<(reason: FailedBindReason) => void>();

  /** A field presence reads was written: recompute once per synchronous run
   *  (R2.3). Flag off: nothing. */
  function markPresenceDirty(): void {
    if (!ownershipEnabled() || presenceRecomputeQueued) return;
    presenceRecomputeQueued = true;
    queueMicrotask(() => {
      presenceRecomputeQueued = false;
      recomputePresence(false);
      // After the recompute, so a listener reads presence as announced.
      markFactsDirty();
    });
  }

  /**
   * The published state's facts changed, or may have (#2358 PR 5a-3): tell
   * each `onFactsChanged` listener once, after the current synchronous run of
   * writes (a queued microtask). Called by every presence setter (through
   * `markPresenceDirty`) and where `child`, the queued-start state or the
   * failed-bind latch changes. Flag off, or with no listener, nothing is
   * queued.
   */
  function markFactsDirty(): void {
    if (!ownershipEnabled() || factsNotifyQueued || factsListeners.size === 0) return;
    factsNotifyQueued = true;
    queueMicrotask(() => {
      factsNotifyQueued = false;
      notifyEach(factsListeners, "facts");
    });
  }

  /**
   * The launcher's facts for ownership's published state (#2358 PR 5a-3;
   * ownership design §10.2, ADR-054's 5a-3 amendment). Null while ownership
   * is off. A reader: it writes nothing (the licence read is `decideRefusal`,
   * as `status()` reads it).
   */
  function launcherFacts(): LauncherFacts | null {
    if (!ownershipEnabled()) return null;
    const failedBind = bindFailed();
    // Start cannot help these (ownership design §10.2, "Where Start can
    // help"): a sign-in, licence or missing-CLI refusal. A tripped breaker
    // and Off still count: Start resets the one and leaves the other.
    const blocked =
      lastError === "needs-login" ||
      lastError === "unlicensed" ||
      lastError === "cli-unusable" ||
      lastError === "binary-not-found";
    return {
      running: child !== null && !child.killed,
      startPending:
        messageStartQueued || passesQueued > 0 || launching > 0 || restartTimer !== null,
      off: standby === "off",
      notSetUp: configured === false,
      stayingDown:
        breakerTripped || (lastError !== undefined && restartTimer === null && launching === 0),
      bindFailed: failedBind,
      startable:
        !shuttingDown &&
        configured !== false &&
        !blocked &&
        !failedBind &&
        decideRefusal() === null,
    };
  }

  function cancelSettle(): void {
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
  }

  /** Call each listener in its own try/catch (R2.5): a throwing subscriber
   *  cannot stop the others or reach the event loop. */
  function notifyEach<T extends unknown[]>(
    listeners: Iterable<(...args: T) => void>,
    what: string,
    ...args: T
  ): void {
    for (const listener of [...listeners]) {
      try {
        listener(...args);
      } catch (err) {
        // Name and message only: a subscriber's error could carry ownership
        // state into the log, which redacts only owner handles.
        const brief = err instanceof Error ? `${err.name}: ${err.message}` : typeof err;
        console.error(`[Launcher] A ${what} subscriber threw (ignored): ${brief}`);
      }
    }
  }

  /**
   * Recompute presence (R2.1) and announce a transition with the timing R2.3
   * gives its predicate. `atOnce` is the run start's synchronous recompute and
   * the settle timer's re-evaluation. Total (R2.5).
   */
  function recomputePresence(atOnce: boolean): void {
    if (!ownershipEnabled()) return;
    try {
      presenceRecomputes += 1;
      const bound = lastRunBound; // (i)
      const isConfigured = configured === true; // (ii)
      const notOff = standby !== "off"; // (iii)
      const noBreaker = !breakerTripped; // (iv)
      const noError = lastError === undefined || restartTimer !== null || launching > 0; // (v)
      if (!noBreaker || !noError) presenceErrorLatch = true;
      const present =
        bound && isConfigured && notOff && noBreaker && noError && !presenceErrorLatch;
      const trip = tripAtOnce;
      tripAtOnce = false;
      if (presenceSuppressed) {
        cancelSettle();
        return;
      }
      if (present === announcedPresent) {
        // A change that reverted before it was announced announces nothing.
        cancelSettle();
        return;
      }
      if (!present && !atOnce && !trip && bound && notOff) {
        // Only (ii), (iv), (v) or the latch turned it: the settle. A settle
        // already pending keeps its start.
        if (settleTimer === null) {
          settleTimer = setTimeout(() => {
            settleTimer = null;
            recomputePresence(true);
          }, presenceSettleMs);
          settleTimer.unref?.();
        }
        return;
      }
      cancelSettle();
      announcedPresent = present;
      console.error(
        `[Launcher] Tandem's Claude is ${present ? "present" : "not present"} (ownership)`,
      );
      notifyEach(presenceListeners, "presence", present);
    } catch (err) {
      console.error("[Launcher] Presence recompute failed (ignored):", err);
    }
  }

  /** The run start (R2.8), at the deferred bind point: after `confirmBind` has
   *  returned and the transport has recorded its bind. Conditions read here. */
  function deferredRunStart(rec: SpawnRecord): void {
    try {
      if (rec !== latestRecord || rec.tornDown || rec.cause !== undefined) return;
      setLastRunBound(true);
      bindFailedLatch = false;
      presenceErrorLatch = false;
      console.error("[Launcher] Tandem's Claude's run started: its spawn bound (ownership)");
      recomputePresence(true);
      if (!presenceSuppressed) notifyEach(runStartListeners, "run-start");
    } catch (err) {
      console.error("[Launcher] Run start failed (ignored):", err);
    }
  }

  /** Set a spawn's teardown cause; the first cause set wins (Ruling F). */
  function setCause(rec: SpawnRecord | null | undefined, cause: TeardownCause): void {
    if (rec && rec.cause === undefined) rec.cause = cause;
  }

  /** May this spawn be judged failed to bind (R1.4)? */
  function judgeable(rec: SpawnRecord): boolean {
    return (
      rec === latestRecord &&
      !rec.everBound &&
      rec.windowStarted &&
      !rec.judged &&
      (rec.cause === undefined || rec.cause === "fault")
    );
  }

  /** The latest spawn failed to bind (R1.4, R1.5, R1.6). */
  function failBind(rec: SpawnRecord, reason: FailedBindReason): void {
    rec.judged = true;
    try {
      bindFailedLatch = true;
      markFactsDirty();
      setLastRunBound(false);
      console.error(`[Launcher] Tandem's Claude's spawn did not bind: ${reason} (ownership)`);
      if (!presenceSuppressed) notifyEach(failedBindListeners, "failed-bind", reason);
    } catch (err) {
      console.error("[Launcher] Failed-bind judgement failed (ignored):", err);
    }
  }

  /** Site (b) of R1.4: a caller of `releaseTurnDelivery` that tears the
   *  active spawn down before its exit. Only a record not yet torn down. */
  function judgeActiveAtRelease(): void {
    const rec = activeTurnDelivery?.record;
    if (rec && !rec.tornDown && judgeable(rec)) failBind(rec, "torn-down-unbound");
  }

  async function readIntegration(): Promise<ClaudeCodeIntegration | null> {
    const store = createIntegrationsStore(opts.integrationsBase);
    const file = await store.read();
    const found = file.integrations.find(isLaunchableClaudeCode);
    return found ?? null;
  }

  function sessionFilePath(): string {
    return path.join(opts.integrationsBase, SESSION_FILE_NAME);
  }

  function readSavedSession(): SavedSession | undefined {
    try {
      const raw = fs.readFileSync(sessionFilePath(), "utf8");
      const parsed = JSON.parse(raw) as {
        sessionId?: unknown;
        cwd?: unknown;
        loginRecheckOwed?: unknown;
      };
      if (typeof parsed.sessionId !== "string") return undefined;
      // UUID-shape gate: anything else is either corruption or tampering.
      if (!UUID_V4_PATTERN.test(parsed.sessionId)) {
        console.error("[Launcher] launcher-session.json sessionId is not UUID-shaped — ignoring");
        return undefined;
      }
      // Absent is the documented legacy case. Present-but-not-a-string is
      // corruption or tampering — only this module writes the file, and it
      // always writes a string. Both end up on the permissive "resume anywhere"
      // branch, so the corrupt one gets a log line for symmetry with the
      // sessionId gate above; without it a tampered file changes launcher
      // behaviour leaving no trace at all.
      if ("cwd" in parsed && typeof parsed.cwd !== "string") {
        console.error("[Launcher] launcher-session.json cwd is not a string — treating as unknown");
      }
      return {
        sessionId: parsed.sessionId,
        // Deliberately `undefined` rather than defaulted — `sessionCwdMatches`
        // decides what an unknown origin means, in one place.
        cwd: typeof parsed.cwd === "string" ? parsed.cwd : undefined,
        loginRecheckOwed: parsed.loginRecheckOwed === true,
      };
    } catch (err) {
      // ENOENT is the normal "no session yet" path and must stay silent.
      // Anything else — malformed JSON, EACCES, a file truncated by a kill
      // mid-write (this is not an atomic write) — silently drops the user's
      // conversation, so say so.
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        console.error("[Launcher] Could not read launcher-session.json — starting fresh:", err);
      }
      return undefined;
    }
  }

  /** `cwd` is written alongside the id because a Claude Code session is only
   * resumable from the directory it was created in — see `sessionCwdMatches`. */
  function writeSavedSession(
    sessionId: string,
    cwd: string | undefined,
    loginRecheck = false,
  ): void {
    const record: SavedSession = { sessionId, cwd };
    if (loginRecheck) record.loginRecheckOwed = true;
    try {
      fs.writeFileSync(sessionFilePath(), JSON.stringify(record, null, 2), {
        encoding: "utf8",
        mode: 0o600,
      });
    } catch (err) {
      console.error("[Launcher] Failed to persist session id:", err);
    }
  }

  /** Record or drop `loginRecheckOwed` on the saved session (#1780), keeping
   * its id and its CREATED cwd as they are. A no-op when the file no longer
   * names `sessionId` — it was cleared or replaced, so the next spawn is fresh
   * and its bootstrap turn is the re-check anyway. */
  function persistLoginRecheck(sessionId: string, owed: boolean): void {
    const saved = readSavedSession();
    if (saved?.sessionId !== sessionId || saved.loginRecheckOwed === owed) return;
    writeSavedSession(saved.sessionId, saved.cwd, owed);
  }

  function clearSavedSession(): void {
    try {
      fs.unlinkSync(sessionFilePath());
    } catch {
      // best-effort
    }
  }

  /**
   * Persist an explicitly-requested cwd as the integration's `workingDirectory`.
   *
   * Without this, the first crash silently undoes the move: `scheduleRestart` →
   * `startInternal` → `buildPlan()` is called with NO override, so `resolveCwd`
   * falls back through the integration to `homeCwd()` and Claude reappears in
   * the folder the user just moved it out of. Persisting is what makes "restart
   * Claude here" also mean "and stay here" — across restarts and across a Tandem
   * restart.
   *
   * Called with the RESOLVED `plan.cwd`, not the caller's raw string, so what is
   * stored is exactly what the spawn runs in.
   *
   * Best-effort: a write failure is logged, never thrown. The spawn that follows
   * still uses the requested cwd, so a failed write costs durability only —
   * strictly less than failing the relaunch the user asked for.
   *
   * Deliberately NOT shared with `makeWorkingDirHandler` (`api-routes.ts`), which
   * does the same read-modify-write from the Settings route. That one validates a
   * raw user string, supports clearing to `null`, and 404s on a missing
   * integration; this one takes an already-resolved path and stays silent. It
   * also selects the integration with `readIntegration`'s predicate
   * (`isLaunchableClaudeCode`, i.e. `apply !== "skip"`) rather than the route's
   * looser `kind === "claude-code"`, because the entry to update is the one the
   * supervisor actually launches — both take the FIRST match, so they differ
   * only when the first claude-code entry is skipped and a live one follows it.
   * When those two entries do differ, the Settings UI reads the route's entry
   * while the launcher runs the supervisor's, so Settings can display a working
   * directory the launcher ignores — and every Settings edit then writes
   * somewhere the launcher never reads. Reconciling the two predicates is a
   * Settings-route behaviour change (an entry whose only claude-code
   * integration is `apply: "skip"` would start 404-ing) and is left deliberate
   * here.
   *
   * Known gap: neither path holds a cross-module lock, so any concurrent
   * `integrations.json` writer landing between this read and write loses one of
   * the two updates — not just a Settings save, but the wizard's whole-array
   * `POST /api/integrations`, `applyConfig`, and `tandem setup --apply`, which
   * are likelier collisions. Narrow because the surfaces are single-user and
   * separately inflight-guarded (NOT because they are loopback — since #1293
   * `assertLoopbackForMutation` does gate unconditionally, but a loopback
   * boundary bounds *who* can race, not whether two local writes interleave).
   * Fixing it properly belongs in the store, not here.
   */
  async function persistWorkingDirectory(cwd: string): Promise<void> {
    try {
      const store = createIntegrationsStore(opts.integrationsBase);
      const file = await store.read();
      const idx = file.integrations.findIndex(isLaunchableClaudeCode);
      if (idx === -1) {
        // Expected-impossible: `buildPlan` just found one. Reachable only if the
        // entry was removed or skipped between its read and ours (the wizard's
        // whole-array POST, a hand edit, a sync tool). Loudest branch, not the
        // quietest — silence here reads as a successful move that then reverts.
        console.error(
          "[Launcher] claude-code integration vanished between plan and persist — working directory not saved",
        );
        return;
      }
      const current = file.integrations[idx] as ClaudeCodeIntegration;
      if (current.workingDirectory === cwd) return; // no-op write
      await store.write({
        ...file,
        integrations: file.integrations.map(
          (entry, i): IntegrationConfig =>
            i === idx ? { ...current, workingDirectory: cwd } : entry,
        ),
      });
    } catch (err) {
      console.error("[Launcher] Failed to persist workingDirectory:", err);
    }
  }

  /**
   * Persist a caller-requested cwd, under TWO conditions. Both are load-bearing
   * and each guards a different way of durably moving Claude somewhere the user
   * never asked for.
   *
   * **1. The caller must have meant it (`persistCwd`).** A cwd on the wire is
   * not evidence of intent. `relaunchClaudeCode()` — the "Restart Claude Code"
   * recovery chip on the status pill, empty state and AI toast — runs
   * `relaunchHere(…, { cwdRequired: false })`, which still *sends*
   * `dirname(activeDocumentPath)` whenever any tab is open; it is bare only in
   * the empty state. Persisting that would mean clicking a RECOVERY button with
   * a stray note open silently repoints Claude at that note's folder forever.
   * Only the palette's explicit "relaunch here" (`cwdRequired: true`) sets this.
   *
   * **2. The request must have been honored.** `resolveCwd` short-circuits on
   * `override ?? workingDirectory`, so a present-but-unresolvable override does
   * NOT fall back to the configured directory — it drops through to
   * `os.homedir()`. Persisting that would overwrite the user's project folder
   * with home. Narrow (both callers pre-validate via `resolveRouteCwd`, so it
   * needs a TOCTOU — a rename, an unmounted drive, an AV hold on
   * `realpathSync`) but silent, durable, and destructive.
   *
   * That second question is answered by `resolveCwd` — the one function that
   * decides it — and carried on `SpawnPlan.cwdFromOverride`, rather than being
   * reconstructed here by resolving the same string a second time. Two
   * independent `realpathSync` calls only have to AGREE for this to be correct,
   * and the direction where the second one succeeds after the first failed is
   * the worse one: it persists a folder the spawn is not running in. One
   * resolution has no second answer to drift from — which also eliminates,
   * rather than merely tolerating, a future change to `resolveCwd`'s fallback
   * order. `plan.cwd` is therefore byte-identical to what the spawn runs in.
   *
   * Residual TOCTOU: `resolveCwd` home-confines too since #1822 item 4a, so
   * the route's check and the spawn's check agree — but both are a realpath
   * taken BEFORE `spawn` `chdir`s by path string. A symlink swap after
   * `buildPlan` still lands the spawn outside home, and a `persistCwd` request
   * records `plan.cwd`, the pre-swap canonical path. That narrows the window;
   * it does not close it. Persisting `plan.cwd` closes only the divergence
   * between the persisted and the resolved value.
   *
   * Note the write lands BEFORE `spawnOnce`, so a spawn that then throws leaves
   * the setting already moved. Deliberate: the user asked to move, and the next
   * restart should still honour it.
   */
  async function persistRequestedCwd(
    plan: SpawnPlan,
    requested: string | undefined,
    persistCwd: boolean | undefined,
  ): Promise<void> {
    if (!persistCwd || requested === undefined) return;
    if (!plan.cwdFromOverride) {
      // The request did not survive resolution (a rename, an unmounted share,
      // an AV hold on `realpathSync` between the route's check and ours). The
      // spawn is about to run somewhere else; saying so is the whole point —
      // the user asked to move Claude permanently and it did not happen, and
      // this was the only untraced branch in a change whose purpose is
      // removing exactly that.
      console.error(
        `[Launcher] Requested working directory ${sanitizeForLog(requested)} could not be resolved — spawning in ${plan.cwd}, workingDirectory left unchanged`,
      );
      return;
    }
    await persistWorkingDirectory(plan.cwd);
  }

  function resolveCwd(
    integration: ClaudeCodeIntegration,
    override?: string,
  ): {
    cwd: string;
    fromOverride: boolean;
    workingDirectoryIgnored: WorkingDirectoryIgnored | undefined;
  } {
    const candidate = override ?? (integration as { workingDirectory?: unknown }).workingDirectory;
    let rejected: WorkingDirectoryIgnored["reason"] | undefined;
    if (typeof candidate === "string") {
      // Home-confined, like the HTTP routes (#1822 item 4a). The saved
      // `workingDirectory` is writable through `POST /api/integrations` and by
      // hand, so the permissive resolver used here before let either point the
      // next spawn at any directory on disk. ONE resolution decides both the
      // cwd and, on refusal, which reason Settings shows — never a second
      // realpath of the same string (see `persistRequestedCwd`). The check is a
      // realpath taken before `spawn` `chdir`s by path string, so a symlink
      // swap is narrowed, not closed.
      const verdict = classifyRouteCwd(candidate, { homeOverride: opts.homeOverride });
      // `override !== undefined`, not truthiness: this must report which INPUT
      // was honored, and an empty-string override (rejected upstream by the
      // routes, but not by this function) would read as "no override".
      if (verdict.ok) {
        return {
          cwd: verdict.cwd,
          fromOverride: override !== undefined,
          workingDirectoryIgnored: undefined,
        };
      }
      rejected = verdict.reason;
    }
    const cwd = opts.homeOverride
      ? (resolveSafeCwd(opts.homeOverride) ?? opts.homeOverride)
      : homeCwd();
    // Reported only for the saved `workingDirectory`. An OVERRIDE that failed
    // is reported by `persistRequestedCwd` when the request asked to persist
    // it; a non-persisting one (relaunch-here) is not logged, which is
    // tolerable only because every route home-confines its override first, so
    // reaching here takes a rename or symlink swap between the two checks. The launch never fails on this — it falls back to home, as an
    // unresolvable directory always has. The log line is for triage; the
    // user's signal is `workingDirectoryIgnored`, which
    // `GET /api/launcher/status` carries (loopback only) to Settings.
    if (override === undefined && typeof candidate === "string" && rejected !== undefined) {
      console.error(
        `[Launcher] workingDirectory ${sanitizeForLog(candidate)} is ${
          rejected === "outside-home" ? "not inside home" : "not a directory that resolves"
        } — spawning in ${cwd}`,
      );
      return {
        cwd,
        fromOverride: false,
        workingDirectoryIgnored: { reason: rejected, workingDirectory: candidate },
      };
    }
    return { cwd, fromOverride: false, workingDirectoryIgnored: undefined };
  }

  function reaperPath(): string {
    const exeName = process.platform === "win32" ? "tandem-reaper.exe" : "tandem-reaper";
    // TANDEM_REAPER_PATH is honored only in dev/test runtimes — both
    // NODE_ENV !== "production" AND not a Tauri sidecar build. Belt-and-suspenders
    // against a malicious shell rc redirecting the reaper inside a packaged sidecar
    // where NODE_ENV may not always be set to "production".
    if (
      process.env.NODE_ENV !== "production" &&
      process.env.TANDEM_TAURI_SIDECAR !== "1" &&
      process.env.TANDEM_REAPER_PATH &&
      fs.existsSync(process.env.TANDEM_REAPER_PATH)
    ) {
      return process.env.TANDEM_REAPER_PATH;
    }
    // 1. Same directory as the running Node binary (npm install layout).
    const adjacent = path.join(path.dirname(process.execPath), exeName);
    if (fs.existsSync(adjacent)) return adjacent;
    // 2. Tauri sidecar layout (resourceDir/binaries/).
    if (process.env.TANDEM_TAURI_SIDECAR) {
      const tauriBin = path.join(path.dirname(process.execPath), "binaries", exeName);
      if (fs.existsSync(tauriBin)) return tauriBin;
    }
    // 3. Dev: top-level reaper crate output.
    const devPath = path.resolve(process.cwd(), "reaper", "target", "release", exeName);
    if (fs.existsSync(devPath) && process.env.NODE_ENV !== "production") return devPath;
    throw new Error(`${REAPER_NOT_FOUND_MARKER} (checked ${adjacent})`);
  }

  /**
   * Nothing startable resolved (#2199): record it where the status shows it,
   * and spawn nothing. Never a bare name in its place — on Windows the
   * reaper's `CreateProcessW` would search the user's working directory for
   * it first. Trips no breaker: there is no child and no loop, and a tripped
   * breaker would make the next setup Apply hold instead of start. Recorded
   * only with no child alive, so a Restart refused here leaves a running
   * Claude's clean status alone.
   */
  function recordCliUnusable(where: string): void {
    if (child === null) setLastError("cli-unusable");
    console.error(
      `[Launcher] ${where}: Claude Code was not found (PATH, ~/.local/bin, TANDEM_CLAUDE_CMD) — not spawning`,
    );
  }

  /** Read the settings for a start (#2195); see `lastGoodSettings`. */
  async function readSettingsNow(): Promise<LauncherSettings> {
    const read = await readSettings();
    if (read.source === "fallback") return lastGoodSettings ?? read.settings;
    lastGoodSettings = read.settings;
    return read.settings;
  }

  /** The newest settings known at spawn time. A Settings change that lands
   * while a start is between its read and its spawn (an unlocked crash restart
   * awaiting its plan) updates `lastGoodSettings` and finds no child to apply
   * to, so the spawn must take it from there rather than from its own read. */
  function latestSettings(read: LauncherSettings): LauncherSettings {
    return lastGoodSettings ?? read;
  }

  function idleMsFor(settings: LauncherSettings): number | null {
    return settings.lifetime === "idle" ? settings.idleMinutes * idleMinuteMs : null;
  }

  /** Enter a standby with no child to stop. `off` owes nothing (#1866), so it
   * drops the gap watch; `awaiting-start` keeps it, so a message sent before the
   * first Start is waiting for the spawn that Start makes. */
  function holdInStandby(kind: LauncherStandby): void {
    setStandby(kind);
    if (kind === "off") {
      wakeOwedAcrossSpawns = false;
      disarmGapWatch();
    }
  }

  /** Record a start the local period held, and say so in the standby
   *  (`awaiting-start`, unless a standby is already set — an idle or
   *  awaiting-start one is kept as it is). */
  function holdForLocalPeriod(kind: HeldStart): void {
    heldStarts.add(kind);
    if (standby === undefined) {
      setStandby("awaiting-start");
      standbyByLocalPeriod = true;
    }
    console.error(
      `[Launcher] Tandem chat is answered by a local model — not starting Claude (${kind}) until it is answered by Claude again`,
    );
  }

  /**
   * A switch of who answers Tandem chat (#1123 A2). To the local model: every
   * wake owed now is cleared (R4.2) — the running spawn's pending wake and
   * the one owed across spawns, which is also the gap watch's raise — and a
   * turn in flight finishes (decision 9). Back to Claude: wakes the
   * supervisor raised itself meanwhile are cleared, so the switch back adds
   * no second wake; then
   *  - the user's own switch back (R5.1) runs every start the local period
   *    held, once, unless Claude is turned off or the user stopped it, and a
   *    held boot only in the automatic mode; the started Claude's first turn
   *    is its one wake (an owed greeting first, else the bootstrap when
   *    fresh or the wake prompt when resumed). A running Claude is woken by
   *    the switch-back wake the push path carries, not here.
   *  - an unasked one (R5.4) starts and wakes nothing: a held start becomes
   *    the `awaiting-start` standby, watch armed.
   * Either way, with no Claude running, a wake is owed to whatever starts it
   * next, so the user's next chat or Start hands what is owed (R5.1, R5.4).
   */
  function onLocalPeriodChange(change: { to: "local" } | { to: "claude"; asked: boolean }): void {
    localSwitchCount += 1;
    wakeOwedAcrossSpawns = false;
    activeTurnDelivery?.clearOwedWakes();
    if (change.to === "local") return;
    if (isAlive()) {
      heldStarts.clear();
      return;
    }
    if (!userStopped && standby !== "off") wakeOwedAcrossSpawns = true;
    // An unasked switch back starts nothing (decision 8, R5.4): the held starts
    // stay recorded beside their `awaiting-start` standby, so the user's own
    // next switch back — after a later local period — still starts them (the
    // review session's ruling, item 13), and a setup Apply is still honoured
    // (item 14). A chat or the user's Start in between starts Claude as any
    // standby does, and that spawn clears them.
    if (!change.asked || heldStarts.size === 0) return;
    const mine = localSwitchCount;
    // The held kinds stay in `heldStarts` while this start waits for the op
    // lock, so a later switch back sees them too (round-1 re-review B2). A
    // start that finds a later switch happened meanwhile does nothing: that
    // switch decides (item 5) — a later own switch back queued its own start,
    // and anything else leaves the kinds held.
    withLock(async () => {
      if (localSwitchCount !== mine || localHeld()) return;
      if (shuttingDown || userStopped || isAlive() || breakerTripped) {
        heldStarts.clear();
        return;
      }
      const settings = await readSettingsNow();
      if (localSwitchCount !== mine || localHeld()) return;
      if (settings.startMode === "off" || userStopped || isAlive()) {
        heldStarts.clear();
        return;
      }
      const held = new Set(heldStarts);
      heldStarts.clear();
      wakeOwedAcrossSpawns = true;
      const automatic =
        held.has("crash") ||
        held.has("licence") ||
        (held.has("boot") && settings.startMode === "auto");
      if (automatic) {
        const kind = held.has("crash") ? "crash" : held.has("licence") ? "licence" : "boot";
        console.error("[Launcher] Tandem chat is answered by Claude again — starting Claude");
        const epoch = stopEpoch;
        try {
          await startInternal(epoch, settings, kind);
        } catch (err) {
          onRestartFailed(err, epoch);
        }
        return;
      }
      // A start held for Tandem's Claude's own work (#2358 piece 36; Bryan,
      // 2026-11-17: "Yes, unless Claude is Off", refined by "Yes, only if
      // still waiting"): asked again here whether anything is still waiting,
      // and started whether or not another AI is attached. Off, a user stop
      // and a crash breaker were refused above; flag off nothing holds it.
      // Asked only when it decides: a chat's own start below runs first when
      // it may, and covers whatever is waiting.
      const forMessage = held.has("message") && standby !== undefined && !anotherAiOn();
      const askWork = !forMessage && held.has("work") && ownershipEnabled();
      const workStillWaiting = askWork && workIsWaiting();
      const forWork = workStillWaiting && standby !== undefined;
      if (forMessage || forWork) {
        console.error(
          forMessage
            ? "[Launcher] Tandem chat is answered by Claude again — starting Claude for the message"
            : "[Launcher] Tandem chat is answered by Claude again — starting Claude for waiting work",
        );
        try {
          await respawn(undefined, undefined, {
            clearSession: false,
            byMessage: true,
            heldAs: forMessage ? "message" : "work",
          });
        } catch (err) {
          recordStartThrow(
            err,
            forMessage
              ? "Could not start Claude for the message"
              : "Could not start Claude for waiting work",
          );
        }
      } else if (askWork && !workStillWaiting) {
        console.error(
          "[Launcher] Tandem chat is answered by Claude again — nothing is waiting for Claude, not starting it",
        );
      }
    }).catch((err: unknown) => {
      console.error("[Launcher] Starting Claude at the switch back failed:", err);
    });
  }
  opts.localPeriod?.subscribe(onLocalPeriodChange);

  /**
   * Mint this spawn's owner handle and write its run files (#2358 PR 3a,
   * Requirement 1). Called only while ownership is on, after admission (no
   * handle is minted for a spawn refused before the write, R1.1). The spawn's
   * state is registered BEFORE the files are written (R4.1), and is not
   * current until its child starts (`markSpawnStarted` in `spawnOnce`).
   *
   * `null` means "launch with neither flag" (R1.5, Rulings D4 and D11): no
   * usable bridge script, a bound address that is not a loopback literal, or
   * any fail-closed step of R1.6. One line names the failed step, never a
   * file's contents, and nothing is left behind.
   *
   * The settings file's keys include every `tandem@…` key Claude Code itself
   * reports installed (`claudeBin plugin list --json`, smoke S1 on Windows: an
   * account-synced `tandem@synced` is in no settings file). The lookup runs
   * beside the directory checks, before the settings reads and any write, and
   * is bounded by `PLUGIN_LIST_DEADLINE_MS`. It falls back to S1's pre-fix
   * state, not to safety: no answer writes only the keys the settings files and
   * `ALWAYS_DISABLED_PLUGIN_KEY` give, after one line naming the reason, so an
   * account-synced key it would have found stays enabled for that run.
   */
  async function prepareRun(plan: SpawnPlan, claudeBin: string): Promise<SpawnRun | null> {
    const baseUrl = loopbackBaseUrl(getBoundMcpAddress());
    if (baseUrl === null) {
      console.error(
        "[Launcher] Not passing the run files: this server's MCP address is not 127.0.0.1 or ::1",
      );
      return null;
    }
    const bridgeScript = opts.stdioBridgeScript ?? STDIO_BRIDGE_DIST;
    if (!fs.existsSync(bridgeScript)) {
      console.error(
        "[Launcher] Not passing the run files: the stdio bridge script is missing from this install",
      );
      return null;
    }
    const handle = mintOwnerHandle();
    const written: string[] = [];
    let ended = false;
    let bind: SpawnBind | undefined;
    const discard = (): void => {
      if (ended) return;
      ended = true;
      if (bind) endSpawn(bind);
      for (const file of written) deleteRunFileTracked(file);
    };
    try {
      let mcpConfigPath = "";
      bind = registerSpawn({
        handle,
        sessionId: plan.sessionId,
        // Probe 11: the file is read only at start, so it goes at first bind.
        onFirstBind: () => {
          if (mcpConfigPath) deleteRunFileTracked(mcpConfigPath);
          // #2358 PR 3b-1, R2.8: latch "ever bound" here; the run start is
          // decided and announced at the deferred bind point, a microtask that
          // runs once `confirmBind` has returned and `noteOwnerHandleBind`
          // has recorded the transport's bind.
          const rec = bind ? recordBySerial.get(bind.serial) : undefined;
          if (rec) {
            rec.everBound = true;
            queueMicrotask(() => deferredRunStart(rec));
          }
        },
      });
      const dir = launcherDirFor(opts.integrationsBase);
      const env = childEnv();
      // Started first, awaited after the directory checks: it never rejects,
      // so leaving it in flight when a check throws loses nothing.
      const installedLookup = listInstalledPlugins({ claudeBin, env, cwd: plan.cwd }).catch(
        (): PluginListLookup => ({ ok: false, reason: "spawn" }),
      );
      await ensureLauncherDir(dir, { create: true, acl: runFileAcl });
      const installed = await installedLookup;
      if (!installed.ok) {
        console.error(
          `[Launcher] Could not list Claude Code's installed plugins (${installed.reason}) — disabling only the Tandem plugin keys its settings files name`,
        );
      } else if (installed.dropped > 0) {
        // A count, never a key: the ids are Claude Code's, unscreened.
        console.error(
          `[Launcher] Claude Code listed ${installed.dropped} Tandem plugin id(s) over ${TANDEM_PLUGIN_KEY_MAX_LENGTH} characters — not disabling them`,
        );
      }
      const keys = await collectTandemPluginKeys({
        env,
        cwd: plan.cwd,
        ...(opts.claudeSettingsHome !== undefined ? { home: opts.claudeSettingsHome } : {}),
        ...(installed.ok ? { installed: installed.keys } : {}),
      });
      // #2440: the two files' per-file checks (on Windows each a PowerShell
      // `Get-Acl` read) run at the same time. Everything that could throw is
      // evaluated first, so no write starts unless both start. `allSettled`,
      // never `Promise.all`: both writes have settled before anything is
      // decided, so a file created by the one still in flight is always in
      // `written` for `discard`, and a second rejection is never unhandled.
      const mcpValue = buildRunMcpConfig({
        nodePath: process.execPath,
        bridgeScript,
        baseUrl,
        handle,
      });
      const settingsValue = buildRunSettings(keys);
      const mcpSuffix = opts.runFileNameSuffix?.("mcp");
      const settingsSuffix = opts.runFileNameSuffix?.("settings");
      const [mcpResult, settingsResult] = await Promise.allSettled([
        writeRunFile(dir, "mcp", mcpValue, runFileAcl, mcpSuffix),
        writeRunFile(dir, "settings", settingsValue, runFileAcl, settingsSuffix),
      ]);
      if (mcpResult.status === "fulfilled") {
        mcpConfigPath = mcpResult.value;
        written.push(mcpConfigPath);
      }
      if (settingsResult.status === "fulfilled") written.push(settingsResult.value);
      // Both failed: mcp's step is the one logged, whichever rejected first.
      if (mcpResult.status === "rejected") throw mcpResult.reason;
      if (settingsResult.status === "rejected") throw settingsResult.reason;
      const settingsPath = settingsResult.value;
      if (opts.runFileWriteHold) await opts.runFileWriteHold();
      const run: SpawnRun = {
        bind,
        mcpConfigPath,
        settingsPath,
        mcpConfigText: runFileText(mcpValue),
        settingsText: runFileText(settingsValue),
        args: ["--mcp-config", mcpConfigPath, "--settings", settingsPath],
        discard,
      };
      return run;
    } catch (err) {
      discard();
      const step = err instanceof RunFileError ? err.step : "unexpected";
      console.error(`[Launcher] Not passing the run files: ${step} failed`);
      return null;
    }
  }

  /** The boot sweep (R1.9): once per supervisor, before its first spawn, only
   * while ownership is on and this process holds the store lock. Never throws. */
  async function sweepRunFilesOnce(): Promise<void> {
    if (runFilesSwept || !ownershipEnabled()) return;
    runFilesSwept = true;
    try {
      if (!storeLockHeld()) return;
      await sweepRunFiles(launcherDirFor(opts.integrationsBase), { acl: runFileAcl });
    } catch (err) {
      console.error(
        `[Launcher] Run-file sweep failed (non-fatal): ${err instanceof RunFileError ? err.step : "error"}`,
      );
    }
  }

  async function buildPlan(cwdOverride?: string): Promise<SpawnPlan | null> {
    const integration = await readIntegration();
    setConfigured(integration !== null);
    if (!integration) return null;

    const { cwd, fromOverride, workingDirectoryIgnored } = resolveCwd(integration, cwdOverride);
    // The last exit's verdict may clear the session; let it land first.
    if (pendingExitVerdict !== null) await pendingExitVerdict;
    const saved = readSavedSession();

    // The resume decision is made HERE, against the planned cwd, rather than at
    // each caller — see `sessionCwdMatches`. `spawnOnce` rewrites the session
    // file whenever `resuming` is false, so a mismatch self-heals.
    let sessionId: string;
    let resuming: boolean;
    let loginRecheck = false;
    if (saved !== undefined && sessionCwdMatches(saved.cwd, cwd)) {
      sessionId = saved.sessionId;
      resuming = true;
      loginRecheck = saved.loginRecheckOwed === true;
    } else {
      if (saved !== undefined) {
        console.error(
          `[Launcher] Saved session belongs to ${saved.cwd} — starting a fresh session in ${cwd}`,
        );
      }
      sessionId = randomUUID();
      resuming = false;
    }

    return {
      integration,
      cwd,
      cwdFromOverride: fromOverride,
      workingDirectoryIgnored,
      sessionId,
      resuming,
      loginRecheckOwed: loginRecheck,
    };
  }

  /** `idleLimitMs`: stop the child after this long without a turn, or `null`
   * to keep it running (#2195). */
  /** `claudeBin` is the caller's `resolveCommand()` answer — absolute, never a
   * bare name (#2199). The caller resolves it, so a missing CLI is answered on
   * its own terms (`cli-unusable`) rather than as a spawn failure. */
  /** `fromRespawn`: called by `respawn` (a Relaunch, Start fresh or Start, or
   * a start nobody clicked that takes the same path). A run-file refusal then
   * schedules no restart — the caller reports the throw (the route's 500, or
   * `recordStartThrow`), as it does every other throw out of `respawn`, so the
   * answer and the status chip agree and the breaker counts nothing. */
  async function spawnOnce(
    plan: SpawnPlan,
    idleLimitMs: number | null,
    claudeBin: string,
    run: SpawnRun | null = null,
    fromRespawn = false,
  ): Promise<ChildProcess> {
    // A throw before `spawn()` returns ends this spawn's run state (R4.4):
    // "already running", a missing reaper, the run files' read-back, a
    // synchronous spawn throw.
    if (child) {
      run?.discard();
      throw new Error("Supervisor already running — call stop() first");
    }

    // A missing reaper throws here, before `child` is set (#2145). Recorded as
    // `binary-not-found` — the code the ENOENT spawn path uses for the same
    // fault — so a boot or crash-restart start that fails this way is not read
    // as a clean stop. No breaker trip: nothing schedules a retry from here.
    // Like the ENOENT branch it overwrites any earlier code, `stop-failed`
    // included; a reaper that vanished is the more actionable of the two.
    let reaper: string;
    try {
      reaper = reaperPath();
    } catch (err) {
      run?.discard();
      setLastError("binary-not-found");
      throw err;
    }
    const claudeArgs = buildClaudeArgs(plan, run ?? undefined);

    const reaperArgs = [String(process.pid), claudeBin, ...claudeArgs];

    // The run files' read-back (smoke S1; Bryan, 2026-11-26, "Guard it before
    // the flip (Recommended)"): Claude Code silently ignores a `--settings`
    // file it cannot parse, so the plugin's Tandem toolset would load beside
    // the launcher's. Synchronous and as late as it can be, with no `await`
    // from here to `spawn()`. It cannot see a file changed after this point
    // and before Claude Code reads it, about half a second after start
    // (`runFileReadsBack`'s TOCTOU paragraph). A read held by another process
    // (EBUSY, EPERM, EACCES) is retried once there, after a synchronous wait of
    // at most 100 ms, so the invariant holds. A refusal is one line naming the
    // kind and the closed-set reason, then the crash path the long-lived
    // "error" handler below takes for a failed spawn: `spawn-failed` and a
    // restart under the breaker, unless a stop is under way or the spawn came
    // from `respawn` (`fromRespawn`: its caller reports the throw, and a
    // restart a moment later would contradict that report — #2599 review).
    // The throw ends this spawn's run state like any other throw before
    // `spawn()` (R4.4).
    if (run) {
      const mcpCheck = runFileReadsBack(run.mcpConfigPath, run.mcpConfigText);
      const settingsCheck = mcpCheck.ok
        ? runFileReadsBack(run.settingsPath, run.settingsText)
        : mcpCheck;
      const err = !mcpCheck.ok
        ? new RunFileGuardError("MCP config", mcpCheck.reason)
        : !settingsCheck.ok
          ? new RunFileGuardError("settings file", settingsCheck.reason)
          : null;
      if (err !== null) {
        run.discard();
        console.error(`[Launcher] Not spawning: ${err.message}`);
        setLastError("spawn-failed");
        if (!stopRequested && !fromRespawn) scheduleRestart();
        throw err;
      }
    }

    console.error(
      `[Launcher] Spawning Claude via reaper. cwd=${plan.cwd} session=${sessionIdForLog(plan.sessionId)} resuming=${plan.resuming}`,
    );

    // Every handler below closes over `spawned`, never the mutable module-level
    // `child`. `child` is reassigned by the next spawn (and nulled on exit), so
    // a late callback from THIS process that dereferenced `child` could act on
    // a *different, newer* process — e.g. writing this spawn's bootstrap turn
    // into a freshly restarted Claude's stdin.
    let spawned: ChildProcess;
    try {
      spawned = spawn(reaper, reaperArgs, {
        cwd: plan.cwd,
        stdio: ["pipe", "pipe", "pipe"],
        // NOT `process.env` — see `childEnv`. The desktop's app-data root must
        // not reach a session whose own `tandem` would then claim it.
        env: childEnv(),
        windowsHide: true,
      });
    } catch (err) {
      run?.discard();
      throw err;
    }
    child = spawned;
    latestSpawned = spawned;
    markFactsDirty();
    if (run) {
      // The child is started: this spawn is now the current one (Terms), and
      // only now can its handle bind. Its own exit or error ends it, attached
      // here before anything else can throw, so a throw between here and the
      // long-lived handlers below cannot leave a live handle behind.
      markSpawnStarted(run.bind);
      spawned.once("exit", run.discard);
      spawned.once("error", run.discard);
    }
    // This spawn's run-state record (#2358 PR 3b-1, Rulings C, F4): flag on
    // only, created here and nowhere earlier, so a spawn that threw or was held
    // before this point has none. The latest spawn is the highest number.
    let record: SpawnRecord | null = null;
    if (ownershipEnabled()) {
      record = {
        n: ++spawnRecordSeq,
        hasRunFiles: run !== null,
        everBound: false,
        windowStarted: false,
        cause: undefined,
        windowTimer: null,
        tornDown: false,
        judged: false,
      };
      latestRecord = record;
      if (run) recordBySerial.set(run.bind.serial, record);
    }

    // In `spawnOnce`, TWO bare statements at the same indentation as
    // `child = spawned;`. NEVER the single-line
    // `attachChildStreamErrorHandlers(spawned, makeStdinGoneHandler(...))`
    // form: it is exactly 100 characters at this indent and biome rewraps it
    // across four lines, which no source-order pin can match.
    //
    // The POSITION — above the bootstrap write below — is what covers it, not
    // merely the presence: the listeners beside stdout/stderr further down run
    // AFTER that first write, so a seam placed there leaves the first write's
    // error to reach uncaughtException.
    //
    // This kill is a SIGTERM to the reaper, which relays it to Claude and
    // SIGKILLs Claude after 5 s, inside `SIGTERM_GRACE_MS` (`reaper/src/relay.rs`,
    // #1994; Windows: the job object). On macOS that is proven only by CI's
    // `reaper/tests/term_relay.rs`, not on hardware, and a SIGKILLed reaper
    // (`stopInternal`'s escalation, `kill -9`) still orphans Claude there.
    //
    // `killedForDelivery` marks that THIS spawn was ended for refusing turns.
    // A boolean, counted once in the exit handler, because one broken child
    // can call `onKill` more than once before it exits (#1868).
    let killedForDelivery = false;
    function markDeliveryKill(): void {
      killedForDelivery = true;
      // A fault kill (#2358 PR 3b-1, R1.3): the stdin-gone and receipt kills.
      setCause(record, "fault");
      // First kill only: the handler may run more than once for one child.
      if (child === spawned && deliveryKillAt === undefined) deliveryKillAt = Date.now();
    }
    const onStdinGone = makeStdinGoneHandler(spawned, () => child === spawned, markDeliveryKill);
    attachChildStreamErrorHandlers(spawned, onStdinGone);

    // A spawn that reached this point supersedes whatever went wrong before it;
    // leaving the old code set would make it resurface on the next clean stop
    // (see the note on SupervisorStatus).
    setLastError(undefined);
    accessDenied = false;
    lastRefusal = null;
    deliveryKillAt = undefined;
    setStandby(undefined);
    heldStarts.clear();
    ownChildSessionIds.add(plan.sessionId);

    // One timestamp for the spawn: the exit handler's `ranFor` and the status
    // route's attachment match must agree on when this child started.
    const spawnedAt = Date.now();
    currentCwd = plan.cwd;
    currentSessionId = plan.sessionId;
    currentSpawnedAt = spawnedAt;
    currentResuming = plan.resuming;
    lastSpawnIgnoredWorkingDirectory = plan.workingDirectoryIgnored;
    // The spawn-started event (#2358 PR 3b-2b4a): flag on only (a record).
    if (record !== null) {
      notifyEach(spawnStartedListeners, "spawn-started", {
        n: record.n,
        sessionId: plan.sessionId,
      });
    }

    // Persist the session id on first successful spawn. We mark it as
    // "current" immediately; if Claude crashes during the resume window we'll
    // drop it in the exit handler.
    if (!plan.resuming) {
      writeSavedSession(plan.sessionId, plan.cwd);
      uncommandedDeaths = null;
    }

    // Track whether this spawn has run long enough to be considered a
    // successful resume. Fresh spawns are inherently "confirmed" — only a
    // --resume that exits early (conversation not found) should clear the
    // saved session. The timer is cancelled in the exit handler and in
    // stopInternal() so it never fires on a deliberate stop.
    let resumeConfirmed = !plan.resuming;
    /** Claude said it has no conversation under this spawn's id
     * (`saysNoConversation`), on stderr or in a `result` envelope. Read once,
     * by the exit verdict, which waits for both streams to end when this could
     * still decide it (`exitStreamDrainMs`). */
    let noConversationFound = false;
    /** Whether each of the child's output streams has ended or closed. An
     * absent stream counts as ended. */
    let stdoutSettled = !spawned.stdout;
    let stderrSettled = !spawned.stderr;
    /** The exit verdict waiting for both streams to settle, if any. */
    let onStreamsSettled: (() => void) | null = null;
    const streamSettled = (which: "stdout" | "stderr"): void => {
      if (which === "stdout") stdoutSettled = true;
      else stderrSettled = true;
      if (stdoutSettled && stderrSettled && onStreamsSettled !== null) {
        const decide = onStreamsSettled;
        onStreamsSettled = null;
        decide();
      }
    };
    const noteNoConversation = (text: string): void => {
      if (!noConversationFound && saysNoConversation(text, plan.sessionId)) {
        noConversationFound = true;
      }
    };
    if (plan.resuming) {
      // The callback nulls the SHARED slot only while it still owns it (#1995):
      // a superseded spawn's leaked timer would otherwise clear the successor's
      // handle out of the slot, leaving `stopInternal` nothing to cancel.
      // Recorded consequence: a superseded spawn's timer is then cancelled by
      // nothing and stays pending until it fires (at most `resumeConfirmMs`).
      // Deliberate and harmless — it sets only its own dead spawn's
      // `resumeConfirmed` and cannot touch the slot.
      const timer = setTimeout(() => {
        resumeConfirmed = true;
        if (confirmTimer === timer) confirmTimer = null;
        // This id loads: earlier unexplained deaths were one-offs. Only while this
        // spawn is current: a superseded spawn's leaked timer (above) proves
        // nothing about the successor resuming the same id, and would hand it
        // a second retry.
        if (child === spawned && uncommandedDeaths?.sessionId === plan.sessionId) {
          uncommandedDeaths = null;
        }
      }, resumeConfirmMs);
      confirmTimer = timer;
    }

    // --- Turn delivery -----------------------------------------------------
    //
    // The supervisor, not the channel shim, is what turns Tandem activity into
    // a Claude turn. Measured 2026-08-04 against a real binary
    // (docs/spikes/channel-push-stream-json.md): under these flags a channel
    // notification does NOT become a turn. The shim loads and receives the
    // event — `push.subscribers` rises while the child runs, and a raw read of
    // `/api/events` shows the frame — but the session then sits silent. An
    // aliveness control (a second turn written by hand onto the same idle
    // session, answered normally) rules out "the process was dead". So the
    // last hop is the broken one, and this is the replacement for it.
    //
    // In-process, by direct subscription: no SSE hop, no localhost round-trip,
    // and no dependence on the shim being installed at all.

    /** True between writing a turn and seeing that turn's `result` envelope. */
    let turnInFlight = false;
    /** When the latest turn was written (#2358 PR 3b-2e2): read only by
     *  `wokenAt`, and only while `turnInFlight`. */
    let lastTurnWrittenAt = 0;
    /** An event arrived mid-turn; wake once the current turn finishes. */
    let pendingWake = false;
    let latchTimer: NodeJS.Timeout | null = null;
    /** `teardownTurnDelivery` has run for this spawn. A write callback that
     * lands after it cannot re-arm `pendingWake` — nothing reads this closure's
     * flag any more — so it must hand the wake to `wakeOwedAcrossSpawns`
     * directly (#1866). */
    let tornDown = false;
    /** This spawn wrote the greeting and has not seen its turn end (#2197). */
    let awaitingGreetingResult = false;
    /** Latched at the FIRST teardown: may a wake owed by this spawn cross to the
     * next one? False when the teardown came from a user `stop()`. Latched rather
     * than read live, because a callback can land after `start()` has already
     * lowered `userStopped` again. */
    let carryOwedWake = true;
    /** `userStopCount` at this spawn's first teardown; see `carryOwedWake`. */
    let stopCountAtTeardown = 0;
    /** Armed by a write to a known-idle child; cleared by ANY parsed envelope
     * (#1867). If it fires, the child accepted the write into its pipe and never
     * read it. */
    let receiptTimer: NodeJS.Timeout | null = null;
    /** Turns written on this spawn that no `result` has closed yet. While
     * above zero, a further write goes to a child that may be mid-turn, so it is
     * not receipt-checked. A count, not a flag: the latch-expiry flush writes a
     * second turn while the first is open, and the first one's `result` must
     * not make the child read as idle while the second may still be running.
     * If the CLI instead folds such a write into the running turn and answers
     * both with one `result`, the count stays above zero and receipt checks stop
     * for the rest of this spawn. The latch still recovers that spawn, so the
     * error is toward the pre-#1867 behaviour, never toward killing a live turn.
     * A stuck count has one more reader: a relaunch of this spawn carries a
     * wake to its successor (`teardownTurnDelivery`, #2181). */
    let unresolvedTurns = 0;

    // --- Idle stop (#2195) -------------------------------------------------
    //
    // The clock runs from the END of the last turn — its `result` — or from the
    // spawn when no turn was written (Bryan, 2026-10-13). It never runs while a
    // turn is in flight, and never once a latch expiry has left a turn
    // unresolved: that errs toward staying up, which is the old behaviour.
    // Tool calls need no clock of their own: under `-p` stream-json the child
    // acts only inside a turn.
    /** This spawn's idle limit; `setIdlePolicy` replaces it. */
    let idleMs = idleLimitMs;
    let idleTimer: NodeJS.Timeout | null = null;
    /** Bumped whenever the clock is reset, so a timer that fired just before a
     * turn — whose stop then waited on the op lock while that turn ran and
     * ended — cannot stop Claude moments after the turn it should have been
     * reset by. */
    let idleGen = 0;

    function clearIdle(): void {
      idleGen += 1;
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    }

    function armIdle(): void {
      clearIdle();
      if (idleMs === null || turnInFlight || unresolvedTurns > 0) return;
      const gen = idleGen;
      idleTimer = setTimeout(() => onIdle(gen), idleMs);
    }

    function onIdle(gen: number): void {
      idleTimer = null;
      // Nothing awaits this, and `index.ts` exits the server on an unhandled
      // rejection, so the chain ends in a catch.
      withLock(async () => {
        // Re-checked under the lock: a wake can land between the timer and the
        // lock, a Settings change can switch the lifetime to `always`, and a
        // delivery kill can already be ending this child (its restart must not
        // be swallowed by a stop flag).
        if (child !== spawned || spawned.killed) return;
        if (gen !== idleGen || idleMs === null || turnInFlight || unresolvedTurns > 0) return;
        console.error(
          `[Launcher] Tandem's Claude was idle for ${Math.round(idleMs / 1000)}s — stopping it until it is needed`,
        );
        await stopByChoice("idle");
      }).catch((err: unknown) => {
        console.error("[Launcher] Idle stop failed:", err);
      });
    }

    function clearLatch(): void {
      turnInFlight = false;
      if (latchTimer) {
        clearTimeout(latchTimer);
        latchTimer = null;
      }
      if (receiptTimer) {
        clearTimeout(receiptTimer);
        receiptTimer = null;
      }
    }

    /** No envelope followed a write to an idle child within `turnReceiptMs`
     * (#1867). Nothing errored — a small write fits in the pipe buffer — so
     * without this the wake would wait out the 10-minute latch. End the child
     * through the stdin-gone handler, which carries its identity and liveness
     * guards and counts toward the `wake-delivery-failed` streak (#1868), and
     * re-arm the wake so teardown carries it to the successor (#1866). */
    function onNoReceipt(): void {
      receiptTimer = null;
      console.error(
        `[Launcher] No turn receipt within ${turnReceiptMs}ms — Claude is alive but not reading its input; ending the session so the wake is retried`,
      );
      clearLatch();
      pendingWake = true;
      onStdinGone(RECEIPT_TIMEOUT);
    }

    /**
     * The bind window (#2358 PR 3b-1, R1.2; Rulings D, E): started by the first
     * turn written to this spawn, inside the region its teardown cancels.
     * Flag off there is no record, so nothing is armed.
     */
    function armBindWindow(): void {
      const rec = record;
      if (rec === null || rec.windowStarted || tornDown) return;
      rec.windowStarted = true;
      rec.windowTimer = setTimeout(() => {
        rec.windowTimer = null;
        try {
          if (rec.cause !== undefined || rec.tornDown || !judgeable(rec)) return;
          failBind(rec, rec.hasRunFiles ? "window-expired" : "no-run-files");
        } catch (err) {
          console.error("[Launcher] Bind window check failed (ignored):", err);
        }
      }, bindWindowMs);
      rec.windowTimer.unref?.();
    }

    /** Write one user turn. Targets `spawned`, not `child`.
     *
     * Returns whether the write was even attempted. Callers must not treat a
     * `false` as delivered: a wake dropped here is a notification the user will
     * never get, and there is no error surface between here and them.
     *
     * Recovery is by retry, not by queueing, and that works only because the
     * wake carries no payload: `tandem_checkInbox` returns everything pending,
     * so ONE later successful wake subsumes every dropped one. A payload-
     * carrying design would have to buffer here instead.
     *
     * A write that fails while the child is still alive ends the child, and
     * the owed wake crosses to the next spawn via `wakeOwedAcrossSpawns`. The
     * failure callback can land on either side of `teardownTurnDelivery`:
     * before it, it re-arms `pendingWake` and teardown promotes that; after it,
     * it promotes directly, gated by the spawn's `carryOwedWake` latch and by
     * `userStopCount`. A user `stop()` still carries nothing, whether it ended
     * this spawn or came after a crash had already ended it (#1866). Either way it touches only
     * this closure and one supervisor-level boolean — never `child`, never a
     * stdin — so a stale callback cannot reach a successor. The bounded cost: a
     * callback that lands after a successor already consumed the flag sets it
     * again, which costs at most one extra payload-free wake, never a lost one. */
    function sendTurn(text: string): boolean {
      const stdin = spawned.stdin;
      if (!stdin?.writable) {
        console.error("[Launcher] Claude stdin not writable — turn not delivered");
        return false;
      }
      armBindWindow();
      // Receipt-check only a write to a child known to be idle. `turnInFlight`
      // blocks writes until a `result`, so a write can find a turn unresolved
      // only after the latch-expiry flush: the flush itself, or any write after
      // the FIRST of the two outstanding turns resolves. That child may
      // legitimately be deep in a silent tool call (#1867).
      const receiptCheckable = unresolvedTurns === 0;
      unresolvedTurns += 1;
      turnInFlight = true;
      lastTurnWrittenAt = Date.now();
      clearIdle();
      if (latchTimer) clearTimeout(latchTimer);
      latchTimer = setTimeout(() => {
        latchTimer = null;
        // Not an error path we can distinguish from a legitimately long turn,
        // so log at a level that reads as diagnostic rather than failure.
        console.error("[Launcher] No result envelope within the wake window — assuming idle");
        turnInFlight = false;
        flushPendingWake();
      }, wakeLatchMs);
      stdin.write(serializeUserTurn(text), (err) => {
        if (!err) return;
        console.error("[Launcher] Failed to write turn:", err.message);
        // A failed write means the pipe is gone and the exit handler is about
        // to run. Drop the latch so it cannot outlive the write, and re-arm the
        // wake so the intent survives into the next spawn rather than dying
        // with this one. Do NOT retry against this stdin — it just refused.
        clearLatch();
        if (tornDown) {
          // Teardown already ran, so `pendingWake` is a dead flag nobody will
          // promote. Carry the wake across directly, unless a user stop ended
          // this spawn, or came after its teardown and already cleared what a
          // crash owed (#1866).
          if (carryOwedWake && userStopCount === stopCountAtTeardown) {
            wakeOwedAcrossSpawns = true;
          }
        } else {
          pendingWake = true;
        }
      });
      if (receiptCheckable) {
        if (receiptTimer) clearTimeout(receiptTimer);
        receiptTimer = setTimeout(onNoReceipt, turnReceiptMs);
      }
      return true;
    }

    /** Send the deferred wake, if one is owed and the session is idle.
     *
     * `pendingWake` is cleared only on a successful write. Clearing it first
     * would mean a failed flush silently consumed the notification: the flag is
     * the only record that a wake is owed, and nothing downstream would ever
     * re-raise it. */
    function flushPendingWake(): void {
      if (!pendingWake || turnInFlight) return;
      // No wake turn while a local model answers chat (#1123 A2, R4.2), not
      // even one the supervisor raised itself; the switch back clears it.
      if (localHeld()) return;
      if (sendTurn(SUPERVISOR_WAKE_PROMPT)) pendingWake = false;
    }

    function onTandemEvent(event: TandemEvent): void {
      if (!isWakeWorthy(event)) return;
      // Coalesce rather than queue: the wake carries no payload, so N events
      // arriving mid-turn collapse to a single follow-up nudge. Claude reads
      // all of them at once via `tandem_checkInbox`.
      if (turnInFlight) {
        pendingWake = true;
        return;
      }
      // Keep the wake owed if the write could not be attempted, so the next
      // turn boundary — or the next spawn — retries it.
      if (!sendTurn(SUPERVISOR_WAKE_PROMPT)) pendingWake = true;
    }

    /** `requestWake` on this spawn (#2358 PR 3b-2a, R1.1): `onTandemEvent`'s
     *  wake without its event filter. The licence (R1.2) and the local period
     *  (R1.3) are checked HERE, at the writer, so any caller inside this file
     *  inherits them: a refusal, or a licence decision that throws, writes and
     *  owes nothing. */
    function requestWakeOnSpawn(): void {
      let refused: boolean;
      try {
        refused = decideRefusal() !== null;
      } catch {
        refused = true;
      }
      if (refused || localHeld()) return;
      if (turnInFlight) {
        pendingWake = true;
        return;
      }
      if (!sendTurn(SUPERVISOR_WAKE_PROMPT)) pendingWake = true;
    }

    const unsubscribeFromEvents = subscribeToEvents(onTandemEvent);
    // Synchronously after the subscribe above, so no event falls between the
    // gap watch and this spawn's own subscription (#2181).
    disarmGapWatch();

    /**
     * Detach this spawn's event subscription and kill its latch timer.
     *
     * Deliberately NOT identity-guarded on `child === spawned`, unlike the
     * child-state resets in the same handlers: the subscription belongs to THIS
     * process whether or not a newer spawn has since replaced it. Skipping it
     * for a superseded spawn would leak the callback for the lifetime of the
     * server, writing wake turns into a dead pipe forever. Idempotent — `exit`
     * and `error` can both fire.
     */
    function teardownTurnDelivery(): void {
      // This spawn's run state ends with it (#2358 PR 3a, R4.3, R4.4). Not
      // identity-guarded, like the rest of this function: `discard` belongs to
      // THIS spawn and ends nothing of a newer one.
      run?.discard();
      // Latch once: `exit` and `error` can both reach here, and a user stop's
      // decision must not be re-read after `start()` lowers `userStopped`.
      if (!tornDown) {
        tornDown = true;
        if (record) {
          record.tornDown = true;
          if (record.windowTimer) {
            clearTimeout(record.windowTimer);
            record.windowTimer = null;
          }
          if (run) recordBySerial.delete(run.bind.serial);
        }
        carryOwedWake = !userStopped;
        stopCountAtTeardown = userStopCount;
        // Hand an undelivered wake to the next spawn rather than dropping it —
        // this runs on crash-restart and on relaunch, not just on a deliberate
        // stop. A user `stop()` carries nothing (#1866).
        //
        // When the supervisor itself is ending this spawn (a relaunch or
        // start-fresh), a turn written but never answered counts as
        // undelivered too (#2181). A write into the pipe of a child that is
        // being killed succeeds, so its callback never re-arms `pendingWake`,
        // and the wake died with the child: SIGTERM on POSIX gives Claude a
        // grace period during which its subscription still takes events. The
        // cost when the child DID read it is one extra payload-free wake.
        //
        // NOT on a crash. There the unanswered turn may be the one that
        // crashed it, and carrying it would re-send it to every resumed
        // successor: a Claude that dies 30 s or more into each attempt never
        // fills the restart breaker's window, so one event would keep that
        // loop going indefinitely, spending a turn each time.
        //
        // Inside the first-teardown latch so a second call cannot re-raise
        // what a user stop between the two cleared.
        const unansweredOnOurKill = stopRequested && unresolvedTurns > 0;
        if ((pendingWake || unansweredOnOurKill) && carryOwedWake) wakeOwedAcrossSpawns = true;
      }
      unsubscribeFromEvents();
      pendingWake = false;
      clearLatch();
      clearIdle();
      // A child that ends before its greeting turn does (a crash, a stop) has
      // not greeted anyone. A crash also ends greeting in this process: the
      // greeting turn may be what crashed it, and the restart must not send it
      // again (the same reasoning as the crash carry above). A stop we asked
      // for — the note's own Restart — may try again.
      if (awaitingGreetingResult) {
        awaitingGreetingResult = false;
        if (greeting?.phase === "pending") greeting.phase = "unanswered";
        if (!stopRequested) greetingCrashedThisProcess = true;
      }
      // Identity-guarded: only drop the shared handle if it still points at
      // THIS spawn. A late exit from a superseded process must not clear the
      // successor's registration and leave it unreleasable by stopInternal.
      // The same guard decides the gap watch (#2181): a superseded spawn's
      // late teardown must not arm it while the successor is subscribed. It
      // sits outside the first-teardown latch on purpose — the identity, not
      // the latch, is what makes that safe.
      if (activeTurnDelivery?.spawned === spawned) {
        activeTurnDelivery = null;
        if (carryOwedWake) armGapWatch();
      }
    }

    activeTurnDelivery = {
      spawned,
      teardown: teardownTurnDelivery,
      isBusy: () => turnInFlight,
      setIdlePolicy: (ms) => {
        idleMs = ms;
        armIdle();
      },
      clearOwedWakes: () => {
        pendingWake = false;
      },
      record,
      requestWake: requestWakeOnSpawn,
      // A wake queued behind the turn in flight is written when that turn
      // ends (`flushPendingWake`), so it reads as woken now. Not while a local
      // model answers chat: the flush writes nothing then. And not once the
      // turn in flight has run as long as the stall threshold: a stuck turn
      // would otherwise hide the banner until the wake latch fired, and again
      // for each message sent meanwhile, so the hide is capped at one
      // threshold per written turn.
      wokenAt: () => {
        if (!turnInFlight || tornDown || localHeld()) return null;
        const now = Date.now();
        if (now - lastTurnWrittenAt >= DELIVERY_STALL_MS) return null;
        return pendingWake ? now : lastTurnWrittenAt;
      },
    };

    // Written on spawn, NOT gated on the CLI's `init` line. Measured against a
    // real `claude` binary on 2026-08-04 (docs/spikes/channel-push-stream-json.md):
    // under `-p --input-format stream-json` the CLI emits no turn envelope until
    // it has received a turn, and `init` then follows the write by <1s. (From
    // 2.1.333 it may print `keep_alive` lines; those are liveness only, never a
    // readiness signal.) Gating
    // the write on `init` is therefore a deadlock — each side waits for the
    // other, and the observed result was a session that sat silent for 200s and
    // produced no output whatsoever.
    //
    // Still fresh-spawn only: a resumed session already carries its history, so
    // a second copy of the prompt would be a duplicate turn.
    //
    // (`init` is also emitted once PER TURN, not once per session, so it could
    // not have served as a one-shot session-ready signal even if it arrived
    // first.)
    //
    // A resumed session gets no bootstrap turn but IS subscribed above, so it
    // wakes on the next piece of Tandem activity. That is the whole reason the
    // resume path is not inert: before this subscription existed it depended on
    // channel push, which finding 2 of the spike shows does not arrive.
    // The one-time greeting (#2197) takes the place of this spawn's first turn:
    // the bootstrap when fresh, the wake / sign-in re-check when resumed. It
    // asks for `tandem_checkInbox` first, so it discharges an owed wake too.
    const greetNow = greetingOwedNow();
    // A spawn that does not greet retires the last greeting's note: the user
    // restarted (the note's own advice) or Claude came back by itself, and an
    // old turn's "hasn't said hello" no longer describes this child.
    if (!greetNow) greeting = null;
    const writeGreeting = (): void => {
      if (!sendTurn(SUPERVISOR_GREETING_PROMPT)) return;
      greeting = { phase: "pending", sentAt: Date.now(), userChatAtStart: readUserChat() };
      awaitingGreetingResult = true;
      wakeOwedAcrossSpawns = false;
    };
    if (!plan.resuming) {
      // The bootstrap prompt already tells Claude to call `tandem_checkInbox`,
      // which surfaces anything that accumulated while nothing was listening —
      // so it discharges any owed wake by itself. That holds only while the
      // prompt asks Claude to answer replies as well as chat and comments: a
      // reply on one of Claude's threads can be what the wake was owed for.
      if (greetNow) {
        writeGreeting();
      } else {
        sendTurn(SUPERVISOR_INITIAL_PROMPT);
      }
      wakeOwedAcrossSpawns = false;
    } else {
      // A re-check owed by a previous Tandem run (see
      // `SavedSession.loginRecheckOwed`), adopted so a signed-in `result`
      // clears the persisted copy too.
      if (plan.loginRecheckOwed) loginRecheckOwed = true;
    }
    if (plan.resuming && greetNow) {
      writeGreeting();
    } else if (
      plan.resuming &&
      // While a local model answers chat (#1123 A2, R4.2, R4.4) no owed wake
      // is written — only the sign-in re-check, which is not a wake.
      ((wakeOwedAcrossSpawns && !localHeld()) || loginRecheckOwed)
    ) {
      // `loginRecheckOwed` (#1780): a resumed CLI is silent until it is sent a
      // turn, so Check again after a sign-in refusal must send one. A fresh
      // spawn's bootstrap turn above already is that re-check.
      if (sendTurn(SUPERVISOR_WAKE_PROMPT)) wakeOwedAcrossSpawns = false;
    }
    // A spawn that wrote no turn starts its idle clock now; one that did starts
    // it at that turn's `result`.
    armIdle();

    function handleStdoutLine(line: string): void {
      const trimmed = line.trim();
      if (!trimmed) return;
      // Deliberate discard: in stream-json mode stdout carries ONLY the JSON
      // envelope. Anything else is a non-Claude process, a pre-protocol banner,
      // or a wrapper's own chatter — none of it is ours to interpret, and none
      // of it is lost, because a real diagnostic goes to stderr, which the
      // handler below already logs verbatim. Re-logging it here would double
      // every message.
      //
      // This parser speaks Claude's stream-json envelope specifically. The
      // supervisor only spawns Claude today, so no provider guard is needed
      // here -- but one MUST be added back the moment a second provider can
      // reach this handler, or we would write a Claude-shaped user turn into
      // a foreign process's stdin.
      if (!trimmed.startsWith("{")) return;

      let parsed: {
        type?: string;
        subtype?: string;
        is_error?: boolean;
        errors?: string[];
        result?: unknown;
        api_error_status?: unknown;
        permission_denials?: unknown;
      };
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        // Started with `{` but isn't JSON — surface it rather than swallow it.
        console.error(`[Claude] ${trimmed}`);
        return;
      }

      // A `keep_alive` line (Claude Code 2.1.333+) proves the process is alive,
      // not that it read a turn (#2679). It must not clear the receipt timer —
      // a child alive but not reading its stdin would otherwise never be ended
      // — and it carries nothing the `result` handling below reads.
      if (isLivenessOnlyEnvelope(parsed)) return;

      // Any other parsed envelope proves the child read what it was sent
      // (#1867). Not only `init`: if a future CLI stops re-emitting it, this
      // fails soft to the latch rather than into a kill loop, which is why the
      // check above is a denylist of known liveness-only envelopes and not an
      // allowlist of receipt types. A banner or a `{`-prefixed non-JSON line
      // above never reaches here, so it does not count.
      if (receiptTimer) {
        clearTimeout(receiptTimer);
        receiptTimer = null;
      }

      // A `result` envelope ends a turn, whatever its subtype — that is the
      // idleness signal wake coalescing runs on. Confirmed against a real
      // binary (spike, 2026-08-04): `result` follows every turn, and `init` is
      // re-emitted per turn rather than per session.
      if (parsed.type === "result") {
        // A doomed `--resume` reports itself here under stream-json, as an
        // `errors` entry (#2358 S2). `result` too, in case a build moves it.
        // Each checked for type: the envelope is the child's untyped JSON.
        // Errored envelopes only: a successful turn's `result` is Claude's
        // own reply, which can quote the message (a pasted launcher log), and
        // a false match clears a live conversation.
        const resultErrored =
          parsed.is_error === true ||
          (typeof parsed.subtype === "string" && parsed.subtype.startsWith("error"));
        if (resultErrored) {
          if (Array.isArray(parsed.errors)) {
            for (const e of parsed.errors) if (typeof e === "string") noteNoConversation(e);
          }
          if (typeof parsed.result === "string") noteNoConversation(parsed.result);
        }
        clearLatch();
        // A completed turn is the proof of healthy delivery that ends a
        // wake-delivery kill streak (#1868). Deliberately `result` only: `init`
        // proves the turn was read, not that the session can finish one.
        deliveryKillStreak = 0;
        unresolvedTurns = Math.max(0, unresolvedTurns - 1);
        // The greeting is this spawn's first turn, so the first `result` is its
        // end (#2197). A message it wrote has already flipped it to answered.
        // A turn that ran spends the greeting whether or not a chat reply was
        // seen: "once" must not hang on spotting the reply (a hello posted in
        // a comment thread, a client sending no session id that we could
        // match), because a miss would re-send it on every later spawn. Only
        // an errored turn — Claude never got to speak, the sign-in refusal
        // among them — leaves it owed, so the start after the fix greets.
        // "Errored" is either signal: `is_error` (the least-verified field —
        // #1267 saw none during the spike) or an `error_*` subtype.
        if (awaitingGreetingResult) {
          awaitingGreetingResult = false;
          if (greeting?.phase === "pending") greeting.phase = "unanswered";
          // `error*` only: a subtype this build does not know must not leave
          // the greeting owed, or every later spawn would greet again.
          // `typeof` first: the envelope is the child's untyped JSON, and a
          // throw here would reach the process's fatal-error handler.
          const errored =
            parsed.is_error === true ||
            (typeof parsed.subtype === "string" && parsed.subtype.startsWith("error"));
          if (!errored) spendGreeting();
        }

        // A launched session has no approval surface (ADR-047 §4), so a tool
        // call that would have prompted is refused silently. Say so on stderr
        // (#2286) — the one place a user debugging "Claude did nothing" looks.
        const denials = describePermissionDenials(parsed.permission_denials);
        if (denials !== null) console.error(`[Launcher] ${denials}`);

        // A Claude Code that is not signed in answers every turn with this
        // refusal and never exits (#1780; see `NOT_SIGNED_IN_RESULT`). Stop:
        // retrying cannot help, and the pending wake's write would only earn
        // another refusal, so return before `flushPendingWake`. The kill does
        // not go through `onStdinGone`, so it never counts toward the
        // wake-delivery streak. A credential that is not valid (a 401, smoke
        // S3) is treated the same way (`signInFailureOf`): same code, same
        // trip, same not-present; only its one log line differs. A 403 is not
        // (`accessErrorOf`, below).
        const signInFailure = signInFailureOf(parsed);
        if (signInFailure !== null) {
          if (child === spawned) {
            // The sign-in trip (#2358 PR 3b-1, amendment 2): its cause first,
            // and its not-present at once, identified by this site.
            setCause(record, "sign-in");
            if (ownershipEnabled()) tripAtOnce = true;
            setLastError("needs-login");
            setBreakerTripped(true);
            loginRecheckOwed = true;
            persistLoginRecheck(plan.sessionId, true);
            console.error(
              signInFailure === "not-signed-in"
                ? "[Launcher] Claude Code is not signed in — not retrying. Run `claude` in a terminal to sign in, then use Check again."
                : "[Launcher] Claude Code's sign-in or API key is not valid (HTTP 401) — not retrying. Fix the sign-in or API key Claude Code uses (run `claude` in a terminal), then use Check again.",
            );
            // Its handle stops binding now, not when the exit arrives (R4.4).
            run?.discard();
            try {
              // Intentional: a not-signed-in Claude is no evidence about the
              // conversation, so its exit must keep the session.
              commandKill(spawned, "SIGTERM");
            } catch {
              // best-effort, same as stopInternal
            }
          }
          return;
        }
        if (child === spawned && loginRecheckOwed) {
          loginRecheckOwed = false;
          persistLoginRecheck(plan.sessionId, false);
        }

        // An access error, a 403 (Bryan, 2026-11-27, "401 only signs out
        // (Recommended)"): the credential was accepted and the request
        // refused, so signing in again cannot help. Tandem's Claude keeps
        // running — no trip, no breaker, no sign-in chip — and the turn ends
        // as any other. Logged once until a turn succeeds (each wake would
        // otherwise repeat it), and shown in Settings through the status's
        // `accessDenied`.
        if (child === spawned) {
          const accessError = accessErrorOf(parsed);
          if (accessError !== null) {
            if (!accessDenied) {
              console.error(
                `[Launcher] Claude Code's API access was refused (HTTP 403): "${accessError}" — Tandem's Claude keeps running. Check the account, organization or API key permissions Claude Code uses.`,
              );
            }
            accessDenied = true;
          } else if (
            parsed.is_error !== true &&
            !(typeof parsed.subtype === "string" && parsed.subtype.startsWith("error"))
          ) {
            // A turn that succeeded: the same "errored" test the greeting
            // uses above, so an `error_*` subtype does not count as one.
            accessDenied = false;
          }
        }

        // NOTE (#1267): `errors` was not seen during the spike; the #2358 S2
        // smoke (Windows, 2.1.332) logged a doomed resume's message through
        // this line, so the field exists at least on that failure. Note this is
        // logging only — it must not gate `clearLatch()` above, or an
        // unrecognised result shape would wedge wakes permanently.
        if (parsed.is_error && Array.isArray(parsed.errors)) {
          console.error(`[Claude] Output error: ${parsed.errors.join("; ")}`);
        }

        flushPendingWake();
        // After the flush: a wake it wrote is a new turn, and the clock starts
        // at THAT turn's end instead.
        armIdle();
      }
    }

    // setEncoding, not chunk.toString(): the decoder is stateful and holds back
    // a partial multi-byte sequence until its remaining bytes arrive. Decoding
    // each chunk independently replaces any non-ASCII character straddling a
    // chunk boundary with U+FFFD.
    //
    // Scope, stated honestly because it was measured: U+FFFD inside a JSON
    // string is still valid JSON, and the only fields dispatched on today
    // (`type`, `subtype`) are ASCII — so per-chunk decoding does NOT currently
    // drop protocol messages, and no end-to-end test can detect it. What it
    // corrupts is every *content* field: the `result` text logged below, and
    // anything a future branch reads. Silent, unrecoverable downstream, and one
    // line to prevent. See `createLineFramer`'s unit tests for the mechanism.
    spawned.stdout?.setEncoding("utf8");
    const stdoutFramer = createLineFramer(handleStdoutLine);
    spawned.stdout?.on("data", (text: string) => stdoutFramer.push(text));
    // A stream can end mid-line (no trailing newline). Without this the last
    // message — often the `result` envelope — would never be seen.
    // `close` too: a destroyed stream closes without ending. Both are
    // idempotent, and either one releases a waiting exit verdict.
    const stdoutDone = () => {
      stdoutFramer.flush();
      streamSettled("stdout");
    };
    spawned.stdout?.on("end", stdoutDone);
    spawned.stdout?.on("close", stdoutDone);

    // stderr is line-buffered for the same reason stdout is: a per-chunk
    // console.error splits one Claude diagnostic across two log lines and
    // glues unrelated ones together.
    spawned.stderr?.setEncoding("utf8");
    const stderrFramer = createLineFramer((line) => {
      const text = line.trimEnd();
      if (!text) return;
      console.error(`[Claude] ${text}`);
      // Where a text-mode `--resume` prints its no-conversation message.
      noteNoConversation(text);
    });
    spawned.stderr?.on("data", (text: string) => stderrFramer.push(text));
    const stderrDone = () => {
      stderrFramer.flush();
      streamSettled("stderr");
    };
    spawned.stderr?.on("end", stderrDone);
    spawned.stderr?.on("close", stderrDone);

    spawned.on("error", (err: NodeJS.ErrnoException) => {
      // A child `error` is not a failed bind (#2358 PR 3b-1, Ruling O).
      setCause(record, "child-error");
      teardownTurnDelivery();
      const wasCurrent = child === spawned;
      // CRITICAL: clear child state so status() doesn't lie about being
      // running and so subsequent start()/relaunch() actually re-attempt.
      // ENOENT is unrecoverable without user action — trip the breaker
      // immediately rather than schedule a doomed restart.
      // Guarded on identity: a late event from a superseded spawn must not
      // erase the handle of the process that replaced it.
      if (wasCurrent) {
        child = null;
        markFactsDirty();
        currentCwd = undefined;
        currentSessionId = undefined;
        currentSpawnedAt = undefined;
        currentResuming = false;
        // Cancel the confirmation timer — spawn errors don't flow through the
        // exit handler, so confirmTimer must be cleared here too. Inside the
        // identity guard (#1995): when this spawn has been superseded the slot
        // holds the SUCCESSOR's handle, and clearing it would leave the
        // successor's `resumeConfirmed` false for its whole life, so a later
        // no-conversation message or second unexplained exit — long after the
        // id had loaded — would satisfy `shouldClearSession` and unlink
        // `launcher-session.json` — the #1169/#1268 class. The leaked-timer
        // risk this clear used to cover is gone: the confirmation callback now
        // nulls the shared slot only while it still owns it.
        //
        // Node emits `'error'` on a child only for spawn, kill or send failure,
        // within a tick of `spawn()`, so in practice a spawn that started,
        // accepted a turn and was then superseded does not produce one. The
        // guard does not rely on that: `supervisor-turn-delivery.test.ts`
        // mocks `spawn` file-wide and emits `'error'` on a superseded spawn.
        if (confirmTimer) {
          clearTimeout(confirmTimer);
          confirmTimer = null;
        }
      }
      // A superseded spawn's error is about a process nobody is waiting on
      // (#2145). It must not set `lastError` over the successor's state, trip
      // the breaker (ENOENT) or schedule a restart beside a live successor —
      // the same rule as the exit handler's `!wasCurrent` return (#1995).
      if (!wasCurrent) {
        console.error("[Launcher] Superseded spawn error (ignored):", err);
        return;
      }
      if (err.code === "ENOENT") {
        setLastError("binary-not-found");
        setBreakerTripped(true);
        console.error(
          `[Launcher] Reaper or Claude binary not found (${err.message}). Install Claude Code: npm i -g @anthropic-ai/claude-code`,
        );
      } else {
        setLastError("spawn-failed");
        console.error("[Launcher] Reaper spawn error:", err);
        if (!stopRequested) scheduleRestart();
      }
    });

    spawned.on("exit", (code, signal) => {
      teardownTurnDelivery();
      const ranFor = Date.now() - spawnedAt;
      console.error(`[Launcher] Reaper exited (code=${code} signal=${signal} after ${ranFor}ms)`);
      // Identity-guarded for the same reason as the error handler above.
      const wasCurrent = child === spawned;
      // A superseded spawn's exit must not act on state the successor now
      // owns (#1995): neither the timer slot this spawn no longer holds, nor
      // the single `launcher-session.json` the successor is running on.
      if (wasCurrent) {
        child = null;
        markFactsDirty();
        // Cancel the confirmation timer — the process has already exited.
        if (confirmTimer) {
          clearTimeout(confirmTimer);
          confirmTimer = null;
        }
      }
      // Read now, at the exit: a superseded spawn's leaked confirmation timer
      // must not flip it while the verdict waits for the streams.
      const confirmedAtExit = resumeConfirmed;
      const commandedKill = commandedKills.has(spawned);

      // The verdict waits for stdout and stderr to end when Claude's message
      // could still change it (#2358 S2): Node may emit `exit` before the last
      // stream data is read, and a doomed `--resume` writes its message and
      // exits at once. Only then: every other exit's verdict cannot depend on
      // the message, so it keeps its synchronous timing. Bounded by
      // `exitStreamDrainMs`, so a pipe a grandchild holds open cannot stall
      // the next spawn; past it, the verdict is made on what arrived.
      //
      // The restart below is still scheduled now, so "a restart is underway"
      // (`restartTimer`, presence, `restartPending`) reads exactly as before.
      // What waits is the next spawn's plan: `buildPlan` awaits
      // `pendingExitVerdict` before it reads the saved session, so no spawn —
      // the restart, or a user's Start in the window — can resume a session
      // this verdict is about to clear.
      const messageCouldDecide =
        plan.resuming && !confirmedAtExit && code !== null && code !== 0 && !noConversationFound;
      if (!messageCouldDecide || (stdoutSettled && stderrSettled)) {
        judgeExit();
      } else {
        let release!: () => void;
        const verdict = new Promise<void>((resolve) => {
          release = resolve;
        });
        // Only the current spawn's verdict gates the next plan: it is the only
        // one that can clear the session (`stillLatest`). A superseded spawn's
        // late exit must not take the single slot, or it would replace the
        // current spawn's still-pending verdict there, and a `buildPlan`
        // awaiting it could read a session that verdict is about to clear.
        if (wasCurrent) pendingExitVerdict = verdict;
        const settle = () => {
          try {
            judgeExit();
          } finally {
            if (pendingExitVerdict === verdict) pendingExitVerdict = null;
            release();
          }
        };
        const drainTimer = setTimeout(() => {
          if (onStreamsSettled === null) return;
          onStreamsSettled = null;
          console.error(
            `[Launcher] Claude's output did not end within ${exitStreamDrainMs}ms of its exit — judging the exit on what arrived`,
          );
          settle();
        }, exitStreamDrainMs);
        // Never what keeps the process alive: with nothing else running there
        // is no next plan to hold back.
        drainTimer.unref?.();
        onStreamsSettled = () => {
          clearTimeout(drainTimer);
          settle();
        };
      }

      // Only the CURRENT spawn's exit may restart anything. A superseded one has
      // already been replaced: `stopInternal` does not wait for a handle that is
      // already `killed` (the stdin-gone, receipt and sign-in kills all leave
      // one), and `respawn` then lowers `stopRequested` and the breaker, so this
      // late exit would otherwise schedule a restart behind the relaunch.
      if (stopRequested || !wasCurrent) return;

      // A child we ended because it stopped accepting turns (#1868). The
      // windowed breaker in `scheduleRestart` cannot see this loop at a human
      // cadence — one wake every 30 s or slower never fills its window, and
      // `restartIndex` resets once a child has lived 30 s — so it has its own
      // count, with no time window.
      if (killedForDelivery && ++deliveryKillStreak >= DELIVERY_KILL_LIMIT) {
        setBreakerTripped(true);
        // Same guarded, fail-open probe as `scheduleRestart`'s trip: a missing
        // CLI (exit 127) can have its stdin error land before Node records the
        // exit, and that user needs Setup, not Restart.
        const cliUsable = probeCliUsableFailOpen("a wake-delivery failure");
        setLastError(cliUsable ? "wake-delivery-failed" : "cli-unusable");
        console.error(
          cliUsable
            ? `[Launcher] Claude was ended ${deliveryKillStreak} times in a row because it stopped accepting turns — giving up. Restart Claude Code to retry.`
            : "[Launcher] Claude kept failing to accept turns and the Claude CLI is missing or cannot be started — check the integration setup.",
        );
        if (cliUsable) {
          // Guarded for the same reason as the probe: this runs inside an
          // `exit` emit, where a throw is an uncaughtException.
          try {
            reportDeliveryTrip(DELIVERY_TRIP_REPORT);
          } catch (err) {
            console.error("[Launcher] Wake-delivery report failed:", err);
          }
        }
        return;
      }

      scheduleRestart();

      /** Everything that depends on the exit's verdict: the session clear, the
       * retry counter and judging site (a). Synchronous in the exit unless it
       * waits for the streams (above). */
      function judgeExit(): void {
        // Still the latest spawn: current at the exit, and no other spawn
        // started since. The same #1995 rule as `wasCurrent`; held across a
        // wait as defence in depth, since `buildPlan` already holds the next
        // spawn back until this runs.
        const stillLatest = wasCurrent && latestSpawned === spawned;
        // The verdict, computed once: the clear below and judging site (a) must
        // agree, and the counter it reads is updated in between.
        const exitShape = {
          resuming: plan.resuming,
          code,
          resumeConfirmed: confirmedAtExit,
          commandedKill,
          noConversationFound,
        };
        const priorUncommandedDeaths =
          uncommandedDeaths?.sessionId === plan.sessionId ? uncommandedDeaths.count : 0;
        const clearSession = shouldClearSession({ ...exitShape, priorUncommandedDeaths });
        if (stillLatest) {
          // If the resume failed before being confirmed, drop the stale session so
          // the next restart goes fresh: at once when Claude said the
          // conversation is not there. Anything else keeps it: the reaper's own
          // signal death (`code` null) and our own kill's 143 or 137 always,
          // any other non-zero exit — a crash, an outside or fault kill, a
          // Windows kill's 1, a native crash's byte — once (`shouldClearSession`).
          // The old ranFor < RESUME_GRACE_MS guard was broken because claude --resume
          // takes ~6 s to detect a missing conversation — longer than RESUME_GRACE_MS
          // was set (5 s), so the session was never cleared (issue #1169).
          if (clearSession) {
            console.error(
              `[Launcher] Resume failed before confirmation — clearing saved session (${
                noConversationFound ? "Claude has no such conversation" : `code=${code}`
              })`,
            );
            clearSavedSession();
            uncommandedDeaths = null;
          } else if (isUncommandedResumeDeath(exitShape)) {
            uncommandedDeaths = { sessionId: plan.sessionId, count: priorUncommandedDeaths + 1 };
            console.error(
              `[Launcher] Resumed Claude died before confirmation (code=${code}) without saying the conversation is missing — keeping the saved session for one more resume`,
            );
          }
        }
        // Judging site (a) (#2358 PR 3b-1, R1.4): here, with the exit code and
        // the streams in hand. The #1169 shape — an exit that clears the saved
        // session (`shouldClearSession`) — is never judged; its record is torn
        // down at the exit, so no later release judges it either. An exit that
        // keeps the session (a null code, our own kill's 143 or 137, or a first
        // unexplained non-zero exit — a fault kill's 143 on Linux and a Windows
        // kill's 1 among them) is not that shape and is judged.
        if (record !== null && judgeable(record) && !clearSession) {
          try {
            failBind(record, "torn-down-unbound");
          } catch (err) {
            console.error("[Launcher] Bind judgement failed (ignored):", err);
          }
        }
      }
    });

    // Await the immediate spawn outcome so an exec failure reaches the caller
    // (relaunch/startFresh) instead of resolving `{ ok: true }` while the error
    // lands only on stderr. `spawn()` reports exec failures ASYNCHRONOUSLY via
    // "error" — without this race the route's try/catch never sees them.
    // Resolve on "spawn" (the process actually started; later errors/exits then
    // flow through the long-lived handlers above). Reject on an "error" that
    // beats "spawn". The "exit" guard only fires in the pathological
    // exit-without-spawn case — without it that case would hang this await
    // *while holding withLock*, permanently wedging the supervisor.
    // Bound to the captured `spawned` ref, not the module-level `child` (the
    // long-lived error handler nulls `child`, which would defuse cleanup).
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        spawned.off("spawn", onSpawn);
        spawned.off("error", onEarlyError);
        spawned.off("exit", onEarlyExit);
      };
      const onSpawn = () => {
        cleanup();
        resolve();
      };
      const onEarlyError = (err: NodeJS.ErrnoException) => {
        cleanup();
        // The long-lived child.on("error") handler (registered earlier) has
        // already cleared state (and, for ENOENT, tripped the breaker); we
        // only translate the error for the caller here.
        if (err.code === "ENOENT" || err.code === "EACCES" || err.code === "EISDIR") {
          // The reaper binary is present-but-unrunnable → same user-actionable
          // class as "not found". Reuse the shared marker so api-routes maps it
          // to LAUNCHER_ERROR_REAPER_NOT_FOUND + the "reinstall Tandem" hint.
          reject(new Error(`${REAPER_NOT_FOUND_MARKER} (spawn ${err.code}: ${err.message})`));
        } else {
          reject(err);
        }
      };
      const onEarlyExit = (code: number | null, signal: NodeJS.Signals | null) => {
        cleanup();
        reject(new Error(`reaper exited before spawn (code=${code} signal=${signal})`));
      };
      spawned.once("spawn", onSpawn);
      spawned.once("error", onEarlyError);
      spawned.once("exit", onEarlyExit);
    });
    return spawned;
  }

  /** `probeCliUsable`, total and failing OPEN (a probe that could not run is
   * not evidence the CLI is missing). Both breaker trips call it from inside a
   * child `error`/`exit` emit, where a throw is an uncaughtException — see
   * `scheduleRestart`. `fallback` names what is reported instead. */
  function probeCliUsableFailOpen(fallback: string): boolean {
    try {
      return probeCliUsable();
    } catch (err) {
      console.error(`[Launcher] CLI probe failed; reporting ${fallback}:`, err);
      return true;
    }
  }

  function scheduleRestart(): void {
    // Already given up — nothing to schedule, and re-entering would re-run the
    // trip branch's probe. One failed spawn can reach here TWICE: the "error"
    // and "exit" handlers both call this. Both calls are behind a `wasCurrent`
    // identity guard (the "error" handler's since #2145), so a superseded
    // spawn never reaches here; this return stays as defence in depth.
    if (breakerTripped) return;
    if (restartTimer) {
      clearTimeout(restartTimer);
      // Null it too, so the handle never outlives the timer it named. The
      // breaker branch below returns without setting a new one;
      // `restartPending` already ignores the timer once the breaker trips, so
      // this is hygiene, not a fix (#2180).
      setRestartTimer(null);
    }

    // Circuit breaker: drop attempts older than the window, then check count.
    const now = Date.now();
    recentAttempts = recentAttempts.filter((t) => now - t < CIRCUIT_BREAKER_WINDOW_MS);
    recentAttempts.push(now);
    if (recentAttempts.length > CIRCUIT_BREAKER_MAX_ATTEMPTS) {
      setBreakerTripped(true);
      // Disambiguate WHY it crash-looped, because the two causes have opposite
      // remedies and the UI routes off this one field. A missing or unstartable
      // CLI needs the integration wizard; anything else (stale --resume session,
      // auth failure, OOM, bad plugin) needs a restart, and sending that user to
      // the wizard tells them to install software they already have.
      //
      // Probed once, here, rather than per status poll: it is a filesystem walk,
      // and a CLI installed later is found by the next Start anyway, which
      // resolves its command afresh (#2199). Synchronous, so this
      // and `breakerTripped` above land in the same tick — see `probeCliUsable`.
      // Guarded because this runs inside the child's "error"/"exit" handlers,
      // which Node calls synchronously from `emit()` with no try/catch in this
      // file, and inside `onRestartFailed`'s `.catch`. A throw there is not a
      // failed diagnosis — it becomes an `uncaughtException` (or an
      // `unhandledRejection`), and `index.ts`'s handler exits the process for
      // anything that isn't a known Hocuspocus error. That would kill the whole
      // editor at the precise moment the launcher was trying to explain itself,
      // which is strictly worse than the bug this branch exists to fix. The
      // pre-change code could not throw here — it was one assignment — so the
      // guard is a cost of adding I/O, not defensive habit. `probeCliUsable` is
      // also an injection seam, so totality cannot be assumed from the default.
      //
      // Fails OPEN to `circuit-open`: a probe that could not run is not
      // evidence the CLI is missing, and "go install Claude Code" is the more
      // alarming and less recoverable of the two claims to make wrongly. This
      // is exactly the pre-change behaviour.
      const cliUsable = probeCliUsableFailOpen("a plain crash loop");
      setLastError(cliUsable ? "circuit-open" : "cli-unusable");
      console.error(
        `[Launcher] Circuit breaker tripped: ${recentAttempts.length} restart attempts in ${CIRCUIT_BREAKER_WINDOW_MS}ms — giving up. ${
          cliUsable
            ? "Restart Tandem to retry."
            : "The Claude CLI is missing or cannot be started — check the integration setup."
        }`,
      );
      return;
    }

    const delay = restartBackoffs[Math.min(restartIndex, restartBackoffs.length - 1)];
    restartIndex++;
    console.error(`[Launcher] Restarting Claude in ${delay}ms (attempt ${restartIndex})`);
    setRestartTimer(
      setTimeout(() => {
        setRestartTimer(null);
        // Nothing awaits this promise, so a rejection here is an
        // unhandledRejection, and `index.ts` exits the whole server on one
        // (#2125). Caught at this site rather than inside `startInternal`
        // because `start()`'s caller relies on the throw to report a failed boot.
        // The epoch is read at fire time; a stop before then cleared this timer.
        const epoch = stopEpoch;
        startInternal(epoch).catch((err: unknown) => onRestartFailed(err, epoch));
      }, delay),
    );
  }

  /** A crash restart's `buildPlan` threw: `integrations.json` could not be
   * read or did not validate. MUST be total, because it runs in the `.catch`
   * whose whole job is that nothing escapes. */
  function onRestartFailed(err: unknown, epoch: number): void {
    if (epoch !== stopEpoch || child !== null) {
      // A stop or relaunch passed through during the read, and it owns the
      // outcome now: a retry would bring Claude back after a user stop or race
      // the relaunch, and a `lastError` would be stale on whatever that stop or
      // relaunch left. The epoch catches the relaunch while its own read is
      // still in flight; the `child` half covers a spawn that happened
      // meanwhile without passing through `stopInternal` (a locked `start()`,
      // or another restart chain).
      console.error("[Launcher] Superseded restart's plan read failed (ignored):", err);
      return;
    }
    if (breakerTripped) {
      console.error("[Launcher] Restart plan read failed after the breaker tripped:", err);
      return;
    }
    const code = (err as { code?: unknown } | null)?.code;
    if (typeof code === "string" && TRANSIENT_READ_CODES.has(code)) {
      // Antivirus or a sync client holding the file: usually gone in a moment,
      // so it takes the crash loop's backoff and breaker. A lock that persists
      // usually trips the breaker, though a loop already at the longest backoff
      // can stay under its window and keep retrying, as any crash loop can.
      console.error("[Launcher] Restart could not read integrations.json — retrying:", err);
      scheduleRestart();
      if (breakerTripped) {
        console.error("[Launcher] Giving up: integrations.json stayed unreadable");
      }
      return;
    }
    // A future schema, a file that fails validation, or an errno a retry
    // cannot fix (EISDIR, ENOTDIR…): the user's Restart awaits `buildPlan` and
    // shows the real message.
    setLastError("spawn-failed");
    console.error("[Launcher] Restart failed — staying down until Restart:", err);
  }

  /** Internal start without lock acquisition — called by scheduleRestart,
   * `resumeAfterLicence` and the public `start()` wrapper. `epoch` is the
   * `stopEpoch` this start belongs to; the restart timer passes the one its
   * failure handler checks. */
  async function startInternal(
    epoch = stopEpoch,
    known?: LauncherSettings,
    kind: Exclude<HeldStart, HeldAs> = "crash",
  ): Promise<void> {
    // Counted for `restartPending` (#2180). The restart timer nulls itself and
    // calls this synchronously, so no status poll lands between the two.
    setLaunching(launching + 1);
    try {
      await planAndSpawn(epoch, known, kind);
    } finally {
      setLaunching(launching - 1);
    }
  }

  /** `known`: settings the caller already read (boot), so they are not read
   * twice. */
  async function planAndSpawn(
    epoch: number,
    known: LauncherSettings | undefined,
    kind: Exclude<HeldStart, HeldAs>,
  ): Promise<void> {
    if (child) return;
    if (breakerTripped) return;
    stopRequested = false;
    userStopped = false;
    // Covers the boot window, and a start after a user stop, from here to the
    // spawn's own subscribe (#2181). After the `child` check, never before it:
    // arming beside a live spawn would owe its successor a duplicate wake.
    armGapWatch();
    const settings = known ?? (await readSettingsNow());
    const plan = await buildPlan();
    // `buildPlan` yields, and `scheduleRestart` calls this function WITHOUT the
    // op lock — so a user `stop()` can complete during that await. It takes the
    // lock, finds `child` already null, and resolves successfully. Without this
    // re-check the restart then spawns anyway: `stop()` reported success and
    // Claude silently comes back, event subscription and all.
    //
    // The epoch half covers a `relaunch`/`startFresh` in the same window
    // (#2125). `respawn` lowers `stopRequested` before its own `buildPlan`, so
    // the flag alone reads as untouched, and this stale restart would spawn
    // from its old plan and make the user's Restart fail "already running".
    if (stopRequested || epoch !== stopEpoch) {
      console.error(
        "[Launcher] Stop or relaunch requested while building the spawn plan — not spawning",
      );
      return;
    }
    // Same window, same reason (#1995): the pre-await check above is a read of
    // a flag that moves DURING the await, exactly like `stopRequested`. The
    // trip comes from an unlocked restart chain running beside this call;
    // since #2125 a loop of failing reads can trip it with no child alive.
    // Pinned by a `start()` whose read is held while such a loop trips.
    if (breakerTripped) {
      console.error("[Launcher] Breaker tripped while building the spawn plan — not spawning");
      return;
    }
    // And `child` (#2358 flip-blocker row, 3b-2b1b-R0): a spawn that did not
    // move the stop epoch (a licence resume, under the lock) can land during
    // the reads above. Checked here, before the Off and local-period holds,
    // so neither runs beside a live child: the local hold would set an
    // `awaiting-start` standby and arm the standby watch beside it, and the
    // Off hold would clear the wake owed across spawns and disarm the gap
    // watch.
    if (child !== null) {
      console.error("[Launcher] A Claude started while building the spawn plan — not spawning");
      return;
    }
    // Off holds every non-user start (#2195) — boot, a crash restart, a
    // licence resume — so a Claude the user turned off never comes back on its
    // own. After the re-checks above, so a stop that passed through during the
    // reads still wins. (`on-click` holds only boot; `start()` decides that.)
    if (settings.startMode === "off") {
      holdInStandby("off");
      console.error("[Launcher] Tandem's Claude is turned off — not starting it");
      return;
    }
    if (!plan) {
      console.error("[Launcher] No claude-code integration with apply != skip — skipping");
      return;
    }
    // Licence admission (#1521). Covers boot, the deferred start route and the
    // crash-respawn timer, which all come through here. It REFUSES BY
    // RETURNING, never by throwing: a throw would reach the crash timer's
    // `onRestartFailed` (→ `lastError = "spawn-failed"`) and boot's
    // `startLauncherSupervisor` (→ `launcherUnavailableReason = "spawn-failed"`),
    // both of which misname the cause. It touches no breaker state and
    // schedules no restart; `resumeAfterLicence` is what brings it back.
    //
    // After `buildPlan`'s await, where another spawn can land — so the code is
    // recorded only when no child is alive, and it returns either way.
    const refusal = decideRefusal();
    if (refusal) {
      if (child === null) {
        recordLicenceRefusal(refusal);
        console.error("[Launcher] Not starting Claude Code: AI features are unlicensed");
      }
      return;
    }
    const claudeBin = resolveCommand();
    if (claudeBin === null) {
      recordCliUnusable("Starting Claude");
      return;
    }
    // The local period (#1123 A2, R4.1): no automatic start — boot, the
    // deferred start, a crash restart or a licence resume — while a local
    // model answers chat. Decided after the plan's await, beside every other
    // re-check, and after the Off, plan, licence and CLI checks, so those
    // still report what they report. The held start runs at the user's
    // switch back (R5.1). A message start is the exception: it is held at the
    // top of `stopAndSpawn`, after the licence check only (round-2 item 9),
    // so during the period a missing integration or CLI is reported when the
    // held start runs at the switch back, not when the message arrives.
    // Before the run files (#2358 PR 3a): a held start writes none and mints
    // no owner handle.
    if (localHeld()) {
      holdForLocalPeriod(kind);
      return;
    }
    // The run files (#2358 PR 3a), ownership on only. The write is the first
    // await between planning and `spawn` (R1.8), so everything re-checked after
    // `buildPlan`'s await is re-checked again after it, plus `child` and
    // `shuttingDown`. Keyed on the flag, never on whether the write succeeded:
    // a failed write awaited too, and a stop can have landed during it.
    let run: SpawnRun | null = null;
    if (ownershipEnabled()) {
      run = await prepareRun(plan, claudeBin);
      const why =
        child !== null
          ? "a Claude started meanwhile"
          : stopRequested || epoch !== stopEpoch
            ? "a stop or relaunch was requested"
            : breakerTripped
              ? "the breaker tripped"
              : // Raw: every caller that reaches here after a `stop()` either
                // lowered it first (a locked `start()`) or is caught by the
                // epoch above (a crash restart).
                shuttingDown
                ? "Tandem is shutting down"
                : null;
      const lateRefusal = why === null ? decideRefusal() : null;
      if (why !== null || lateRefusal !== null) {
        run?.discard();
        if (lateRefusal !== null && child === null) recordLicenceRefusal(lateRefusal);
        console.error(
          `[Launcher] Not spawning: ${why ?? "AI features are unlicensed"} while the run files were written`,
        );
        return;
      }
      // The local period may have begun during the write: the start is held,
      // and what the write made is discarded first (its handle stops binding,
      // its files are deleted), so a held start leaves neither behind.
      if (localHeld()) {
        run?.discard();
        holdForLocalPeriod(kind);
        return;
      }
    }
    try {
      const spawned = await spawnOnce(plan, idleMsFor(latestSettings(settings)), claudeBin, run);
      armBackoffReset(spawned);
    } catch (err) {
      // The run files' read-back has logged its one line and taken the crash
      // path already (`spawnOnce`).
      if (err instanceof RunFileGuardError) return;
      console.error("[Launcher] Spawn failed:", err);
      // A synchronous `spawn()` throw sets no code anywhere else (#2145), so a
      // boot or crash-restart start would read as a clean stop. Same idiom as
      // `recordStartThrow`: no child alive and no more specific code already
      // recorded (a missing reaper's `binary-not-found`, or the long-lived
      // error handler's own code on an early spawn error), and no restart
      // already pending (an exit before `'spawn'` has scheduled one).
      if (child === null && lastError === undefined && restartTimer === null) {
        setLastError("spawn-failed");
      }
    }
  }

  /**
   * Reset the backoff once `spawned` has run long enough to be considered
   * stable. Must match RESUME_CONFIRM_MS — a doomed --resume exits at ~6s, so
   * the old 5s timer fired while the process was still alive, resetting
   * restartIndex before the exit and permanently neutering the backoff.
   *
   * Only while THIS spawn is still the current child (#2145): nothing cancels
   * the timer, so a predecessor's must not reset the backoff of a successor
   * that has only just started. A stop nulls or replaces `child`, so the guard
   * covers that too. Armed for every spawn, crash restart and `stopAndSpawn`
   * alike: a message start leaves the index alone when it starts (#2196), so
   * without its own timer a Claude it started could run for hours and still
   * pay the crash loop's backoff on its first crash.
   */
  function armBackoffReset(spawned: ChildProcess): void {
    setTimeout(() => {
      if (child === spawned) restartIndex = 0;
    }, backoffResetMs);
  }

  async function start(): Promise<void> {
    shuttingDown = false;
    // #2358 PR 3b-1, R2.3: only a start that began after the latest `stop()`
    // lifts the presence suppression, on every return.
    const stopsAtEntry = shutdownCount;
    return withLock(async () => {
      try {
        if (child || breakerTripped) return;
        // The settings read counts as launching, so a status poll during it
        // reads "starting" rather than a plain stopped launcher with a Restart
        // button (#2180). It is one small file, so that window is milliseconds.
        let settings: LauncherSettings;
        setLaunching(launching + 1);
        try {
          settings = await readSettingsNow();
        } finally {
          setLaunching(launching - 1);
        }
        // Leftover run files from an earlier run (#2358 PR 3a, R1.9), before
        // this supervisor's first spawn. Ownership on and store lock held only.
        if (ownershipEnabled()) await sweepRunFilesOnce();
        walkthroughHold = walkthroughOwedAtBoot();
        // The walkthrough hold (#2198) is the on-click hold: the same standby, so
        // a message sent meanwhile still starts Claude (#2196) and Start is one
        // click away; the walkthrough's confirm is what releases it.
        if (settings.startMode !== "auto" || walkthroughHold) {
          // The boot hold (#2195). The standby is set BEFORE the plan read, so
          // no poll lands on a plain stopped launcher in between; the plan still
          // runs, for `configured` alone — a user with no integration yet reads
          // as not-configured, and this standby decides their chip once the
          // wizard writes one (`startAfterSetup`, which holds rather than
          // starts while this standby is set).
          holdInStandby(settings.startMode === "off" ? "off" : "awaiting-start");
          if (settings.startMode !== "off") armGapWatch();
          console.error(
            settings.startMode === "off"
              ? "[Launcher] Tandem's Claude is turned off — not starting it"
              : settings.startMode === "on-click"
                ? "[Launcher] Tandem's Claude is set to start on click — waiting for Start"
                : "[Launcher] The v1.0 setup walkthrough is pending — Tandem's Claude waits for it",
          );
          await buildPlan();
          return;
        }
        // Synchronous from the decrement above to the increment inside, so no
        // poll lands between them; the settings travel along rather than being
        // read a second time.
        try {
          await startInternal(stopEpoch, settings, "boot");
        } catch (err) {
          // A boot whose integrations read throws would otherwise leave the
          // status route reading a clean stop (#2145). Recorded only with no
          // child alive and no code already set, as in `recordStartThrow`;
          // rethrown so `index.ts` still logs it.
          if (child === null && lastError === undefined) setLastError("spawn-failed");
          throw err;
        }
      } finally {
        if (ownershipEnabled() && presenceSuppressed && shutdownCount === stopsAtEntry) {
          presenceSuppressed = false;
          // One recompute, announcing the current value if it differs from
          // the last one announced (R2.3): at once, not through the settle.
          queueMicrotask(() => recomputePresence(true));
        }
      }
    });
  }

  // `newCwd` is optional for the same reason `startFresh`'s is: `buildPlan`
  // already falls back through the integration's `workingDirectory` to home, and
  // the chip CTAs fire from surfaces that legitimately have no document open.
  // Requiring one here is what made the empty state's safe recovery unreachable
  // while its session-destroying secondary kept working.
  async function relaunch(newCwd?: string, opts?: RelocateOpts): Promise<RespawnResult> {
    return withLock(() => {
      resetCrashAllowance();
      return respawn(newCwd, opts, { clearSession: false });
    });
  }

  /** The stop+respawn sequence both public entry points perform. They differ by
   * exactly one statement — whether the saved session is dropped first — so the
   * flag is the API and everything else is shared.
   *
   * Callers wrap this in `withLock`; it must NOT lock itself (it awaits
   * `stopInternal`). Declared as a `function`, not a `const` arrow, because it
   * is referenced above its own definition and by `startFresh` below — a
   * `const` would be a TDZ error at the first user relaunch, not at typecheck.
   *
   * Statement order here is load-bearing and pinned by no single test:
   * `clearSavedSession` must precede `buildPlan` (or `startFresh` resumes the
   * session it was asked to drop), `stopRequested = false` must follow
   * `stopInternal`, and the persist must precede `spawnOnce`. */
  async function respawn(
    cwdOverride: string | undefined,
    opts: RelocateOpts | undefined,
    {
      clearSession,
      byMessage = false,
      heldAs = "message",
    }: { clearSession: boolean; byMessage?: boolean; heldAs?: HeldAs },
  ): Promise<RespawnResult> {
    // Licence admission (#1521), at the very top — BEFORE `stopInternal`,
    // `clearSavedSession` and `persistRequestedCwd`, so a refused relaunch
    // never kills a running child, drops a session or moves the cwd. It
    // refuses by THROWING (the routes map it to 403). `lastError` is recorded
    // only with no child alive (a running child would carry a stale code into
    // its healthy run, see `SupervisorStatus`) and never over another code
    // (`recordLicenceRefusal`).
    const refusal = decideRefusal();
    if (refusal) {
      if (child === null) recordLicenceRefusal(refusal);
      throw new LicenseRefusedError(refusal);
    }
    // Nothing to spawn (#2199): with a Claude alive, checked here, BEFORE the
    // stop, for the same reason as the licence — a Restart must not kill a
    // healthy Claude only to find it cannot start another. With none, after
    // the plan (`stopAndSpawn`), so a user with no integration still hears
    // "not set up" rather than "not found".
    if (child !== null && resolveCommand() === null) {
      recordCliUnusable("Restarting Claude");
      return { spawned: false, why: "cli-unusable" };
    }
    // Counted from BEFORE the stop (#2180): `kill()` marks the child killed at
    // once, so `status()` reads not-running for the whole SIGTERM wait, and
    // that is exactly the window that used to offer a Restart button.
    setLaunching(launching + 1);
    try {
      return await stopAndSpawn(cwdOverride, opts, clearSession, byMessage, heldAs);
    } finally {
      setLaunching(launching - 1);
    }
  }

  /**
   * `stopAndSpawnSteps`, plus R2.6 of #2358 PR 3b-1 (Rulings O, F7), flag on
   * only: a throw after its `stopInternal` (the settings or plan read, the
   * spawn) records `spawn-failed` when nothing else was recorded, no child is
   * alive and no restart is pending, so a stopped Tandem's Claude is never left
   * reading as a clean stop (present, with no way back). Never overwrites a code
   * already recorded (`unlicensed`, `binary-not-found`). Flag off this returns
   * the steps' own promise, untouched.
   */
  function stopAndSpawn(
    cwdOverride: string | undefined,
    opts: RelocateOpts | undefined,
    clearSession: boolean,
    byMessage: boolean,
    heldAs: HeldAs,
  ): Promise<RespawnResult> {
    const steps = stopAndSpawnSteps(cwdOverride, opts, clearSession, byMessage, heldAs);
    if (!ownershipEnabled()) return steps;
    return steps.catch((err: unknown) => {
      if (child === null && lastError === undefined && restartTimer === null) {
        setLastError("spawn-failed");
      }
      throw err;
    });
  }

  async function stopAndSpawnSteps(
    cwdOverride: string | undefined,
    opts: RelocateOpts | undefined,
    clearSession: boolean,
    byMessage: boolean,
    heldAs: HeldAs,
  ): Promise<RespawnResult> {
    // What a held message start must leave as it found (review item 15).
    const userStoppedBefore = userStopped;
    /** The Off below was saved as on-click: a hold after that leaves the stop
     *  flag lowered, since the mode is no longer Off (re-review, item 15). */
    let wroteOnClick = false;
    const gapWatchBefore = gapUnsubscribe !== null;
    // A message start is automatic (#1123 A2, R4.1): held while a local model
    // answers chat, and run at the user's switch back. Held HERE, before
    // `stopInternal()` and before the gap watch is armed (round-2 item 9), so
    // a held message start stops nothing, saves no mode (review N1) and arms
    // no watch across the awaits below. The user's own Start, Relaunch and
    // Start fresh, and a setup Apply, are honoured (R4.4).
    if (byMessage && localHeld()) {
      holdForLocalPeriod(heldAs);
      return { spawned: false, why: "held-by-local-model" };
    }
    // A shutdown that begins anywhere in this relaunch (the stop's exit wait,
    // the plan read, the run-file write) is caught after the write (#2358 PR
    // 3a, Ruling M). Counted from here rather than read raw: `stop()` leaves
    // `shuttingDown` raised, and a relaunch after an earlier `stop()` spawns,
    // as before.
    const shutdownsAtEntry = shutdownCount;
    // #2358 PR 3b-1, R1.3: deliberate, set just before the stop.
    setCause(activeTurnDelivery?.record, "deliberate");
    await stopInternal();
    // Resolved before the session is dropped (#2199 review): a Start fresh
    // that finds no Claude Code must not have deleted the conversation on its
    // way to saying so. (Still answered after the plan, so a user with no
    // integration hears "not set up" — and that start fresh still drops it,
    // as before.)
    const claudeBin = resolveCommand();
    if (clearSession && claudeBin !== null) clearSavedSession();
    // relaunch/startFresh always mean "user is actively asking" → clear breaker.
    // A start for a message never runs beside a tripped breaker (the standby
    // watch and `startForMessage` both refuse it), so it has none to clear; it
    // leaves the attempt history alone too, so a message start cannot reset
    // the count of a Claude that is crashing now (#2196).
    if (!byMessage) {
      setBreakerTripped(false);
      recentAttempts = [];
      // The backoff restarts with the history (#2145): a user relaunch is a
      // fresh start, not one more rung of the crash loop. A message start
      // keeps the index and leaves it to `armBackoffReset` below.
      restartIndex = 0;
      deliveryKillStreak = 0;
    }
    // stopInternal() raised the stop flag on the way in. Lower it before the
    // new spawn, or the exit handler treats the *next* crash as a deliberate
    // stop and silently declines to restart — the supervisor stays dead.
    stopRequested = false;
    userStopped = false;
    // `stopInternal` above has nulled `child`; see `planAndSpawn` (#2181).
    armGapWatch();
    let settings: LauncherSettings | undefined;
    let plan: SpawnPlan | null = null;
    try {
      settings = await readSettingsNow();
      plan = await buildPlan(cwdOverride);
    } finally {
      // No spawn is coming (no integration, nothing to run, or a read threw).
      // From `off` the watch armed above owes it nothing (#1866); the standby
      // watch still stands, so a later message can try again.
      if ((plan === null || claudeBin === null) && standby === "off") disarmGapWatch();
    }
    if (!plan || !settings) {
      if (clearSession && claudeBin === null) clearSavedSession();
      return { spawned: false, why: "no-integration" };
    }
    if (claudeBin === null) {
      recordCliUnusable("Starting Claude");
      return { spawned: false, why: "cli-unusable" };
    }
    // Again after those awaits: the switch to the local model may have come
    // during them (review N2). Nothing is owed to undo then: that switch
    // cleared `wakeOwedAcrossSpawns`, and the gap watch armed above acts only
    // on events forwarded externally, which no event of the period is.
    if (byMessage && localHeld()) {
      holdForLocalPeriod(heldAs);
      // Off stays Off: the stop flag and the gap watch go back to how this
      // start found them, so a held message start changes no state.
      userStopped = userStoppedBefore;
      if (!gapWatchBefore) disarmGapWatch();
      return { spawned: false, why: "held-by-local-model" };
    }
    // A user start while the mode is `off` turns it back on as `on-click`
    // (#2195; Bryan's #2196 answer, applied to every user start). After the
    // plan, so a start that finds no integration changes nothing, and after
    // `respawn`'s licence check, so a refused one does not either. This covers
    // relaunch and start-fresh as well as Start: otherwise Claude would run
    // while Settings still said Off, and its first crash would stay down.
    if (settings.startMode === "off") {
      wroteOnClick = true;
      await persistStartMode("on-click");
      // Kept in step with the saved mode: if the spawn below fails, its error
      // outranks this anyway, and if it is retried the pill must not still say
      // "off" while Settings says "on click".
      if (standby === "off") setStandby("awaiting-start");
    }
    await persistRequestedCwd(plan, cwdOverride, opts?.persistCwd);
    // And after that await (review N2), before the run files (#2358 PR 3a):
    // a held message start writes none and mints no owner handle.
    if (byMessage && localHeld()) {
      holdForLocalPeriod(heldAs);
      // Off stays Off: the stop flag and the gap watch go back to how this
      // start found them, so a held message start changes no state.
      if (!wroteOnClick) {
        userStopped = userStoppedBefore;
        if (!gapWatchBefore) disarmGapWatch();
      }
      return { spawned: false, why: "held-by-local-model" };
    }
    // The run files (#2358 PR 3a), ownership on only. This path re-checks two
    // things after the write (Ruling M) — new behaviour here, which had no
    // re-check: every stop takes the lock, so only a shutdown (raised before
    // the lock) and the licence can move. Flag off, nothing here runs.
    let run: SpawnRun | null = null;
    if (ownershipEnabled()) {
      run = await prepareRun(plan, claudeBin);
      const refusal = decideRefusal();
      if (refusal) {
        run?.discard();
        // Recorded before the throw, as `respawn` does, so activation can bring
        // back the Claude this relaunch has already stopped.
        if (child === null) recordLicenceRefusal(refusal);
        throw new LicenseRefusedError(refusal);
      }
      if (shuttingDown && shutdownCount !== shutdownsAtEntry) {
        run?.discard();
        console.error("[Launcher] Not spawning: Tandem is shutting down");
        return { spawned: false, why: "shutting-down" };
      }
      // The local period may have begun during the write: held, and what the
      // write made is discarded first, so a held start leaves nothing behind.
      if (byMessage && localHeld()) {
        run?.discard();
        holdForLocalPeriod(heldAs);
        if (!wroteOnClick) {
          userStopped = userStoppedBefore;
          if (!gapWatchBefore) disarmGapWatch();
        }
        return { spawned: false, why: "held-by-local-model" };
      }
    }
    armBackoffReset(
      await spawnOnce(plan, idleMsFor(latestSettings(settings)), claudeBin, run, true),
    );
    return { spawned: true };
  }

  async function stopInternal(): Promise<void> {
    stopEpoch++;
    stopRequested = true;
    if (restartTimer) {
      clearTimeout(restartTimer);
      setRestartTimer(null);
    }
    if (confirmTimer) {
      clearTimeout(confirmTimer);
      confirmTimer = null;
    }
    const c = child;
    if (!c || c.killed) {
      // Already dead, or never started — nothing to signal. But we must still
      // DROP the handle rather than early-returning with `child` set:
      // spawnOnce() throws when `child` is non-null, so a killed-but-retained
      // handle turns the very next relaunch()/startFresh() into a user-visible
      // "relaunch failed" for a supervisor that is, in fact, idle.
      judgeActiveAtRelease();
      releaseTurnDelivery();
      child = null;
      markFactsDirty();
      currentCwd = undefined;
      currentSessionId = undefined;
      currentSpawnedAt = undefined;
      currentResuming = false;
      return;
    }
    try {
      commandKill(c, "SIGTERM");
    } catch {
      // best-effort
    }
    // Wait for the reaper to exit gracefully. If it doesn't within
    // SIGTERM_GRACE_MS, escalate to SIGKILL (which the reaper's own escalation
    // would do for Claude anyway, but here we're escalating the REAPER itself
    // because its kqueue/PDEATHSIG handler might be stuck). Then a final
    // safety-net timeout so we never block shutdown indefinitely.
    const SIGTERM_GRACE_MS = 6_000;
    const SAFETY_NET_MS = 10_000;
    const exited = await new Promise<boolean>((resolve) => {
      const onExit = () => resolve(true);
      c.once("exit", onExit);
      setTimeout(() => resolve(false), SIGTERM_GRACE_MS);
    });
    if (!exited) {
      console.error("[Launcher] Reaper did not exit on SIGTERM — escalating to SIGKILL");
      try {
        commandKill(c, "SIGKILL");
      } catch {
        // best-effort
      }
      await new Promise<void>((resolve) => {
        c.once("exit", () => resolve());
        setTimeout(resolve, SAFETY_NET_MS - SIGTERM_GRACE_MS);
      });
      if (c.exitCode === null && c.signalCode === null) {
        console.error(
          "[Launcher] Reaper failed to exit even after SIGKILL — abandoning handle, child may persist",
        );
        setLastError("stop-failed");
      }
    }
    // Unconditional, and NOT left to the `exit` handler: the abandon branch
    // above reaches here with a process that is still alive and will never emit
    // `exit`, so this is the only release that runs on that path.
    judgeActiveAtRelease();
    releaseTurnDelivery();
    child = null;
    markFactsDirty();
    currentCwd = undefined;
    currentSessionId = undefined;
    currentSpawnedAt = undefined;
    currentResuming = false;
  }

  /** Best-effort write of the start mode from inside a lock-held operation.
   * Logged, never thrown: the start the user asked for still happens, and the
   * cost of a failed write is that the next launch reads the old mode. */
  async function persistStartMode(mode: LauncherSettings["startMode"]): Promise<void> {
    try {
      // Over an unreadable file, the fields this does not touch come from the
      // last good read, as in `updateSettings`: a Start from Off must not also
      // save the default lifetime over the user's "stop when idle".
      lastGoodSettings = await updateLauncherSettings(
        opts.integrationsBase,
        { startMode: mode },
        lastGoodSettings,
      );
    } catch (err) {
      console.error(`[Launcher] Could not save start mode "${mode}":`, err);
    }
  }

  /**
   * Stop Tandem's Claude because the user or the lifetime setting chose to
   * (#2195), leaving the supervisor in standby. Caller holds the op lock.
   *
   * Runs even with no child alive: `stopInternal` on a null child still bumps
   * `stopEpoch`, raises `stopRequested` and clears `restartTimer`, which is what
   * cancels a crash restart that is only scheduled, or one suspended in its
   * plan read. A child-alive check here would let either bring Claude back
   * after the user turned it off.
   *
   * `lastError` is cleared first, so one present afterwards (`stop-failed`, a
   * reaper that survived SIGKILL) is a fresh diagnosis and outranks `standby`.
   *
   * The child's subscription is released BEFORE the kill, so an event in the
   * SIGTERM grace is never written into a dying pipe:
   *   - `off` carries nothing (#1866), exactly like `stop()`. `userStopped` is
   *     raised BEFORE the release — that order is load-bearing: teardown
   *     latches `carryOwedWake = false` from it, so nothing pending is carried
   *     and teardown arms no gap watch.
   *   - `idle` happens only with no turn pending, so teardown has nothing to
   *     carry; it leaves the gap watch armed and keeps `wakeOwedAcrossSpawns`,
   *     so what the user sends while Claude is idle-stopped is owed to the
   *     spawn that brings it back.
   */
  async function stopByChoice(kind: "off" | "idle"): Promise<void> {
    setLastError(undefined);
    if (kind === "off") {
      userStopped = true;
      userStopCount += 1;
      wakeOwedAcrossSpawns = false;
      // Turned off: nothing the local period held is owed a start (R5.1).
      heldStarts.clear();
      // #2358 PR 3b-1 (R1.3, R1.4 site b): the cause first, then the judgement.
      setCause(activeTurnDelivery?.record, "deliberate");
      judgeActiveAtRelease();
      releaseTurnDelivery();
      disarmGapWatch();
    } else {
      setCause(activeTurnDelivery?.record, "deliberate");
      judgeActiveAtRelease();
      releaseTurnDelivery();
      armGapWatch();
    }
    setStandby(kind);
    await stopInternal();
  }

  function isAlive(): boolean {
    return child !== null && !child.killed && child.exitCode === null && child.signalCode === null;
  }

  async function startByUser(): Promise<RespawnResult> {
    return withLock(async () => {
      // Alive means a child that has not been killed or exited. A handle the
      // sign-in trip or a delivery kill already ended is not, and Start must
      // replace it rather than answer "running" and do nothing.
      if (isAlive()) return { spawned: true };
      resetCrashAllowance();
      return respawn(undefined, undefined, { clearSession: false });
    });
  }

  async function updateSettings(patch: LauncherSettingsPatch): Promise<LauncherSettings> {
    return withLock(async () => {
      let next: LauncherSettings;
      try {
        // An unreadable file merges onto what this supervisor last knew, not
        // onto the fallback: a lifetime change made while antivirus holds the
        // file must not also save `on-click` over the user's real start mode.
        next = await updateLauncherSettings(opts.integrationsBase, patch, lastGoodSettings);
      } catch (err) {
        // Turning Claude off is never refused. If the mode cannot be saved —
        // a file from a newer Tandem, a failed write — Claude still stops now;
        // the caller still gets the error, because the next launch will not
        // know it was turned off.
        if (patch.startMode === "off" && standby !== "off") await stopByChoice("off");
        throw err;
      }
      lastGoodSettings = next;
      if (next.startMode === "off") {
        if (standby !== "off") await stopByChoice("off");
      } else if (standby === "off") {
        // Switching the mode back on does not start Claude by itself: the mode
        // is about launch, and a radio click that spawned a process would be
        // work nobody asked for. Start is one click away.
        setStandby("awaiting-start");
        armGapWatch();
      }
      // Only a lifetime change restarts the clock; a start-mode change leaves it.
      if ((patch.lifetime !== undefined || patch.idleMinutes !== undefined) && isAlive()) {
        activeTurnDelivery?.setIdlePolicy(idleMsFor(next));
      }
      return next;
    });
  }

  /** The user turning Claude off. Carries no owed wake to a later spawn
   * (#1866): the clear lives HERE, not in `stopInternal`, because `respawn`
   * runs `stopInternal` too, and a Restart after a crash must keep the wake the
   * crash owed. */
  async function stop(): Promise<void> {
    // Synchronously, before the lock: a message start already queued AHEAD of
    // this stop must not spawn a Claude that shutdown then SIGTERMs (#2196).
    shuttingDown = true;
    shutdownCount += 1;
    // #2358 PR 3b-1, R2.3: nothing about presence is emitted from here until a
    // `start()` that began after this stop ends.
    if (ownershipEnabled()) {
      presenceSuppressed = true;
      cancelSettle();
    }
    return withLock(async () => {
      userStopped = true;
      userStopCount += 1;
      wakeOwedAcrossSpawns = false;
      heldStarts.clear();
      // A crash may have armed the watch; a user stop carries nothing (#2181).
      disarmGapWatch();
      // Shutdown: no message may start Claude after this (#2196); see
      // `shuttingDown`.
      setStandby(undefined);
      setCause(activeTurnDelivery?.record, "deliberate");
      await stopInternal();
      // The stopped spawn's run files (#2358 PR 3a): flag off there are none,
      // so the wait below is skipped; flag on their deletions are awaited.
      // Bounded (review round 2, item 3): shutdown awaits this before the
      // store lock is released, and the desktop shell allows 5 s; a stuck
      // delete is left to the boot sweep.
      if (pendingRunFileDeletes.size > 0) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
          Promise.allSettled([...pendingRunFileDeletes]),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, RUN_FILE_DELETE_WAIT_MS);
            timer.unref?.();
          }),
        ]);
        if (timer) clearTimeout(timer);
      }
    });
  }

  async function startFresh(cwdOverride?: string, opts?: RelocateOpts): Promise<RespawnResult> {
    return withLock(() => respawn(cwdOverride, opts, { clearSession: true }));
  }

  /** See `Supervisor.wokenAt` (#2358 PR 3b-2e2). Flag off: null, read first. */
  function wokenAt(): number | null {
    try {
      if (!ownershipEnabled()) return null;
      const delivery = activeTurnDelivery;
      if (delivery === null || child !== delivery.spawned || delivery.spawned.killed) return null;
      return delivery.wokenAt();
    } catch {
      return null;
    }
  }

  function status(): SupervisorStatus {
    if (
      child &&
      !child.killed &&
      child.pid !== undefined &&
      currentCwd !== undefined &&
      currentSessionId !== undefined &&
      currentSpawnedAt !== undefined
    ) {
      return {
        running: true,
        reaperPid: child.pid,
        cwd: currentCwd,
        sessionId: currentSessionId,
        resuming: currentResuming,
        // No `spawned === child` identity check: `child` and
        // `activeTurnDelivery` are assigned in one synchronous stretch of
        // `spawnOnce`, and every exit path tears delivery down before nulling
        // `child`, so there is no observable window where they disagree.
        busy: activeTurnDelivery !== null && activeTurnDelivery.isBusy(),
        spawnedAt: currentSpawnedAt,
        ...(greetingLate() ? { greetingLate: true as const } : {}),
        // Running, and not woken while a local model answers chat (R4.5).
        ...(localHeld() ? { heldForLocalModel: true as const } : {}),
        ...(lastSpawnIgnoredWorkingDirectory
          ? { workingDirectoryIgnored: lastSpawnIgnoredWorkingDirectory }
          : {}),
        ...(bindFailed() ? { bindFailed: true as const } : {}),
        ...(accessDenied ? { accessDenied: true as const } : {}),
      };
    }
    // A `cli-unusable` with no crash behind it (#2199) is a reading of the
    // filesystem, so it lapses once Claude Code is there: otherwise it would
    // mask the standby's Start, and the only remedy it names (Set up) would
    // keep offering an install the user has already done. One resolve per
    // poll, only while this is the error; a tripped breaker's copy waits for
    // the user's Restart as before.
    if (
      lastError === "cli-unusable" &&
      !breakerTripped &&
      child === null &&
      resolveCommand() !== null
    ) {
      lastError = undefined;
      // The published state reads it (#2358 PR 5a-3: `tandemStartable` and
      // `notPresentReason`); presence stays Ruling H's, untouched here.
      markFactsDirty();
    }
    const stopped: Extract<SupervisorStatus, { running: false }> = { running: false };
    if (lastError) stopped.lastError = lastError;
    if (restartPending()) stopped.restartPending = true;
    if (configured === false) stopped.configured = false;
    // Beside `restartPending` too: a pending restart with a standby is a START
    // from standby (`respawn` runs while `standby` is still set, until the
    // spawn clears it), which the client shows as "Starting Claude…".
    if (greetingLate()) stopped.greetingLate = true;
    // A `lastError` outranks it, as it outranks `standby`: a crash loop's
    // breaker, a sign-in or licence refusal is the more specific diagnosis.
    if (bindFailed() && lastError === undefined) stopped.bindFailed = true;
    if (lastSpawnIgnoredWorkingDirectory) {
      stopped.workingDirectoryIgnored = lastSpawnIgnoredWorkingDirectory;
    }
    if (standby !== undefined && lastError === undefined) {
      stopped.standby = standby;
      // The conditions the standby watch applies, so the chat panel can promise
      // "resuming" only when a message really will start Claude (#2196). The
      // licence half is the push's own refusal there (a refused event is never
      // forwarded, so it never reaches the watch) and `decideRefusal` here. The
      // in-memory check goes first: once the licence gate ships, `decideRefusal`
      // reads the licence file, and this runs on every status poll.
      const wouldStartOnMessage =
        !shuttingDown && !breakerTripped && !anotherAiOn() && decideRefusal() === null;
      // While a local model answers chat a message starts nothing (#1123 A2,
      // R4.5): the chat panel must not promise "Claude is resuming" under a
      // chat the local model answers.
      if (wouldStartOnMessage && !localHeld()) stopped.startsOnMessage = true;
      if (localHeld() && standby !== "off" && wouldStartOnMessage) {
        stopped.heldForLocalModel = true;
      }
    }
    // A held automatic start is held by the local period alone (R4.5).
    // Never for a Claude the user stopped or turned off (R4.5).
    // A `lastError` is a diagnosis and outranks it, as it outranks `standby`.
    if (
      localHeld() &&
      heldStarts.size > 0 &&
      !userStopped &&
      standby !== "off" &&
      lastError === undefined
    ) {
      stopped.heldForLocalModel = true;
    }
    return stopped;
  }

  /** `status()`'s failed-bind reason (#2358 PR 3b-2e1, ownership design
   *  §8.7). The flag is read here too, so a dark server reports nothing even
   *  if the latch were ever set. A diagnosis, not a choice: it rides beside
   *  `standby` and `restartPending` and changes neither; a `lastError`
   *  outranks it (the stopped arm leaves it off), as it outranks `standby`. */
  function bindFailed(): boolean {
    return ownershipEnabled() && bindFailedLatch;
  }

  /** Tandem is already bringing Claude back, so a Restart button would race it
   * (#2180). Never true beside a tripped breaker: that is "stopped for good",
   * and the failure state must show. */
  function restartPending(): boolean {
    if (breakerTripped) return false;
    if (restartTimer !== null || launching > 0 || messageStartQueued) return true;
    // A delivery kill (#1867/#1868) marks the child killed before its exit
    // schedules the restart; bounded, see `DELIVERY_KILL_EXIT_GRACE_MS`.
    return (
      child !== null &&
      child.killed &&
      !stopRequested &&
      deliveryKillAt !== undefined &&
      Date.now() - deliveryKillAt < DELIVERY_KILL_EXIT_GRACE_MS
    );
  }

  function startAfterSetup(): Promise<TandemClaudeAfterSetup> {
    let decide!: (d: TandemClaudeAfterSetup) => void;
    const decision = new Promise<TandemClaudeAfterSetup>((resolve) => {
      decide = resolve;
    });
    withLock(async () => {
      // This is the walkthrough's confirm, if one was owed: the hold is
      // released (or kept, below) exactly once — but only once there is a
      // Claude Code setup to start. Without one (a Desktop-only "Continue
      // without connecting", a throw before the decision) the hold stays, so
      // an Apply that adds Claude Code later this launch still starts it.
      const heldForWalkthrough = walkthroughHold;
      const plan = await buildPlan();
      if (!plan) return decide("not-configured");
      walkthroughHold = false;
      if (shuttingDown) return decide("held");
      if (isAlive() || restartPending()) return decide("running");
      const settings = await readSettingsNow();
      // The walkthrough's own hold (#2198) is released when the user confirms
      // with the mode automatic — including a mode they just chose in the
      // walkthrough, which is the point of showing it there, and an Off they
      // then reversed. Any other standby, or another mode, holds.
      const releasesWalkthrough =
        heldForWalkthrough && standby === "awaiting-start" && settings.startMode === "auto";
      // Otherwise the user's own Off (an Apply is not a Start), a mode that is
      // not automatic (on-click holds boot, #2195, and a first Apply is boot
      // for a Claude that has never run), or any standby (idle is a choice too).
      if (
        !releasesWalkthrough &&
        (userStopped ||
          settings.startMode !== "auto" ||
          // A standby a local-period hold set is not a choice (#1123 A2): an
          // Apply is honoured like Start (R4.1).
          (standby !== undefined && !standbyByLocalPeriod))
      ) {
        return decide("held");
      }
      // A tripped breaker (a crash loop, a sign-in stop) or a stop that could
      // not be confirmed (its child may still be alive) is a diagnosis for the
      // user to act on: an Apply does not clear it the way their Start does.
      if (breakerTripped || lastError === "stop-failed") return decide("held");
      // Bryan's #2196 rule, applied here as well: never a second AI beside
      // the user's own. Before the licence check, which RECORDS its refusal:
      // a recorded refusal is what activating the licence resumes, and that
      // resume would then start Tandem's Claude beside the user's own AI.
      if (anotherAiOn()) return decide("other-ai");
      const refusal = decideRefusal();
      if (refusal !== null) {
        recordLicenceRefusal(refusal);
        return decide("refused");
      }
      // Checked before "starting" is promised (#2199): a done screen that says
      // starting and then shows nothing is the false claim this answer exists
      // to avoid.
      if (resolveCommand() === null) {
        recordCliUnusable("Setup wrote a Claude Code entry");
        // Nothing started, so nothing was released: the next Apply — after
        // the user installs Claude Code — releases the walkthrough's hold as
        // this one would have.
        walkthroughHold = heldForWalkthrough;
        return decide("cli-unusable");
      }
      decide("starting");
      console.error("[Launcher] Setup wrote a Claude Code entry — starting Tandem's Claude");
      // `respawn` reads the plan and settings again under this same lock: a
      // second read, kept so this start takes respawn's one path rather than
      // a variant fed from the checks above.
      try {
        await respawn(undefined, undefined, { clearSession: false });
      } catch (err) {
        recordStartThrow(err, "Starting Claude after setup failed");
      }
    }).catch((err: unknown) => {
      // A throw before the decision (the plan or settings read): answer
      // rather than leave the route waiting, and never reject — the caller is
      // an HTTP handler whose apply already succeeded.
      decide("unknown");
      console.error("[Launcher] Starting Claude after setup failed:", err);
    });
    return decision;
  }

  /**
   * A start that `respawn` threw out of, for the two starts nobody clicked (a
   * message, a setup Apply). A licence refusal is already recorded. Any other
   * throw — the settings or plan read — records nothing on its own, so record
   * `spawn-failed`: otherwise the pill still offers Start as if nothing had
   * been tried.
   */
  function recordStartThrow(err: unknown, label: string): void {
    if (err instanceof LicenseRefusedError) {
      console.error(`[Launcher] ${label}: unlicensed`);
      return;
    }
    if (child === null && lastError === undefined) setLastError("spawn-failed");
    // The run files' read-back has logged its one line already (`spawnOnce`).
    if (!(err instanceof RunFileGuardError)) console.error(`[Launcher] ${label}:`, err);
  }

  async function refreshConfigured(): Promise<void> {
    // Under the lock so it cannot interleave with a respawn's own plan.
    // `buildPlan` writes `configured`; the plan itself is discarded.
    return withLock(async () => {
      await buildPlan();
    });
  }

  /**
   * Record a licence refusal. `lastRefusal` always takes it: it is what the
   * routes answer with and what `resumeAfterLicence` keys on. `lastError`
   * takes `"unlicensed"` only when it holds no other code: `spawn-failed`,
   * `stop-failed` and the breaker's codes are real diagnoses the refusal must
   * not hide from the status chip.
   */
  function recordLicenceRefusal(refusal: AiRefusal): void {
    lastRefusal = refusal;
    if (lastError !== undefined && lastError !== "unlicensed") return;
    setLastError("unlicensed");
  }

  /** See `Supervisor.resumeAfterLicence`. Under the op lock, and idempotent. */
  async function resumeAfterLicence(): Promise<void> {
    // Unlocked pre-check: activation must never queue behind an in-flight
    // launcher op (a relaunch can hold the lock for seconds) when there is
    // nothing to resume. Re-checked under the lock below.
    if (lastRefusal === null) return;
    return withLock(async () => {
      // A breaker trip is never "resumable on activation", whatever refused
      // after it.
      // An Off after the refusal is covered twice over (#2195): turning Claude
      // off raises `userStopped` here, and `planAndSpawn`'s settings hold
      // refuses any non-user start while the saved mode is off.
      if (child !== null || lastRefusal === null || userStopped || breakerTripped) return;
      console.error("[Launcher] Licence activated — starting Claude Code");
      // Cleared first: a start the gate refuses again re-records it, and a
      // spawn would clear it anyway.
      lastRefusal = null;
      if (lastError === "unlicensed") setLastError(undefined);
      const epoch = stopEpoch;
      try {
        await startInternal(epoch, undefined, "licence");
      } catch (err) {
        // `buildPlan` threw (`integrations.json` unreadable or invalid). Same
        // handling as a crash restart's, so the real cause reaches the chip
        // instead of a stale "unlicensed".
        onRestartFailed(err, epoch);
      }
    });
  }

  function licenceRefusal(): AiRefusal | null {
    return lastRefusal;
  }

  /** R2.7 (#2358 PR 3b-1). Flag off every read is false and nothing fires. */
  const presenceSeam: TandemPresenceSeam = {
    isPresent: () => ownershipEnabled() && announcedPresent,
    subscribe: (cb) => {
      presenceListeners.add(cb);
      return () => presenceListeners.delete(cb);
    },
    onRunStart: (cb) => {
      runStartListeners.add(cb);
      return () => runStartListeners.delete(cb);
    },
    onSpawnStarted: (cb) => {
      spawnStartedListeners.add(cb);
      return () => spawnStartedListeners.delete(cb);
    },
    onFailedBind: (cb) => {
      failedBindListeners.add(cb);
      return () => failedBindListeners.delete(cb);
    },
    standbyNotOff: () => ownershipEnabled() && standby !== "off",
    launcherFacts,
    onFactsChanged: (cb) => {
      factsListeners.add(cb);
      return () => factsListeners.delete(cb);
    },
    diagnosticsForTests: () => ({
      recomputes: presenceRecomputes,
      settlePending: settleTimer !== null,
      lastRunBound,
      startPasses,
    }),
  };

  return {
    start,
    relaunch,
    stop,
    startFresh,
    status,
    refreshConfigured,
    startAfterSetup,
    resumeAfterLicence,
    licenceRefusal,
    startByUser,
    updateSettings,
    appliedSettings: () => (lastGoodSettings ? { ...lastGoodSettings } : null),
    tandemPresence: () => presenceSeam,
    requestWake,
    startOrWake,
    ownSpawn,
    isOwnChildSession,
    wokenAt,
  };
}

/** Exported for unit testing. Resolves a cwd candidate to a canonical path,
 * rejecting UNC paths, Windows `\\?\` / `\\.\` device namespaces, relative
 * paths, and anything that does not canonicalize to a real directory.
 * Returns null on any rejection so callers can fall back to a safe default.
 *
 * This is the *permissive* half. Every cwd a spawn or a route acts on goes
 * through `resolveRouteCwd()` / `classifyRouteCwd()` below, which additionally
 * home-confine — the launcher's own `resolveCwd` included since #1822 item 4a,
 * so a hand-edited `integrations.json` no longer widens the scope. */
export function resolveSafeCwd(candidate: string): string | null {
  if (rejectedSyntactically(candidate)) return null;
  try {
    // This function IS the path validator: it canonicalizes via realpath,
    // rejects non-directories, and returns null on any failure. Callers
    // either gate the result further (resolveRouteCwd home-confines) or
    // accept advanced users' explicit integrations.json scope.
    //
    // CodeQL flags these two lines as js/path-injection and is right that the
    // taint reaches them — the confinement runs after, in resolveRouteCwd, not
    // before. It is accepted, per alert #82 and the async twin's #162: realpath
    // + stat + isDirectory on a syntactically pre-screened path is an existence
    // check, not a read or a write, and the routes that reach here are loopback-
    // and origin-gated. These lines carried `// lgtm[js/path-injection]` for a
    // while; that syntax is LGTM's, code scanning does not honour it, and the
    // alerts fired anyway. A comment that looks like a suppression and is not is
    // worse than none, so it is gone — the record lives in the dismissals.
    const real = fs.realpathSync(candidate);
    const stat = fs.statSync(real);
    if (!stat.isDirectory()) return null;
    return real;
  } catch {
    return null;
  }
}

/**
 * Async twin of `resolveSafeCwd`, for callers on a hot path.
 *
 * `resolveSafeCwd` is `realpathSync` + `statSync`. That is fine for the
 * spawn path (once per launch) and wrong for anything driven by tab switching:
 * a document on a disconnected mapped drive blocks the whole event loop for the
 * SMB timeout. UNC is rejected syntactically before any I/O, but a mapped drive
 * letter looks entirely ordinary.
 *
 * The two are held equivalent by sharing BOTH pure halves — `rejectedSyntactically`
 * here and `homeConfines` in `resolveRouteCwd` — and the same realpath FLAVOUR
 * (`realpathJs` below; the native one disagrees with `realpathSync` on Windows,
 * #2400), so only sync-versus-async differs, plus an equivalence test that runs
 * one case table through both. Two resolvers
 * that could disagree about which paths are acceptable is the split-predicate
 * bug this whole area already shipped once.
 */
export async function resolveSafeCwdAsync(candidate: string): Promise<string | null> {
  if (rejectedSyntactically(candidate)) return null;
  try {
    const real = await realpathJs(candidate);
    const stat = await fsp.stat(real);
    if (!stat.isDirectory()) return null;
    return real;
  } catch {
    return null;
  }
}

/**
 * Node's JS realpath, without blocking the event loop (#2400).
 *
 * `fs.promises.realpath` is the NATIVE implementation, and on Windows it does
 * not return what `fs.realpathSync` returns: it expands an 8.3 short name,
 * turns a mapped drive into a UNC string and a `subst` drive into its physical
 * path. So the async resolvers used to accept, refuse and spell folders
 * differently from the sync ones the launch path uses — the split predicate
 * this pair exists to prevent. The callback form `fs.realpath(path, cb)` is the
 * same JS algorithm as `realpathSync`, so the two halves now agree by
 * construction, on the behaviour the launch path has always had.
 *
 * `fs.realpath` is read at call time, not captured at module load, so a test
 * spy on it sees every call.
 */
function realpathJs(p: string): Promise<string> {
  return new Promise((resolve, reject) => {
    fs.realpath(p, (err, real) => (err ? reject(err) : resolve(real)));
  });
}

/** Pure, I/O-free rejections shared by both resolvers: non-strings, relative
 * paths, Windows UNC (`\\server\share` and `//server/share`) and the `\\?\` /
 * `\\.\` device namespaces. Checked before any fs call so a hostile path never
 * reaches the filesystem.
 *
 * **Delegates to `rejectUnsafeWindowsPrefix` rather than re-spelling the rule.**
 * The hand-rolled copy this replaced named `\\?\`, `\\.\` and `\\` but not the
 * forward-slash forms, and `path.win32.isAbsolute("//attacker/share")` is
 * `true` — so `//attacker/share` passed the screen and reached `realpath`. That
 * made this the one #1417 site needing no precondition at all: it is reachable
 * straight from an HTTP request body via `launcher/api-routes.ts` (`body.cwd`,
 * `workingDirectory`) and from `cwd-preview.ts` at tab-switch frequency.
 *
 * The prefix check runs on **every** platform, not just win32. The old
 * `process.platform === "win32"` gate meant a Linux or macOS server accepted a
 * UNC string, stored it, and handed it back to a Windows client later — the
 * cross-platform hole `windows-path-safety.ts` exists to close. `isAbsolute`
 * stays platform-native, since that is a real portability question rather than
 * a safety one. */
function rejectedSyntactically(candidate: string): boolean {
  if (typeof candidate !== "string" || !path.isAbsolute(candidate)) return true;
  return rejectUnsafeWindowsPrefix(candidate) !== null;
}

/** Is `candidate` (already canonical) inside `homeReal`, or home itself?
 * Pure — shared by the sync and async home-confining resolvers. */
function homeConfines(homeReal: string, candidate: string): boolean {
  const rel = path.relative(homeReal, candidate);
  // Outside home (`rel` starts with `..`), or a different drive on Windows
  // (`rel` is absolute), or the empty string (home itself — allowed).
  if (rel === "") return true;
  return !(rel.startsWith("..") || path.isAbsolute(rel));
}

/** Home-confining variant of `resolveSafeCwd`. Adds: the canonical path must
 * be under `os.homedir()` (also canonicalized) so a malicious loopback page
 * can't pivot Claude into system directories via a junction/symlink the user
 * happens to have under their home tree. The launcher's spawn path uses it
 * too (#1822 item 4a), through `classifyRouteCwd`: a saved `workingDirectory`
 * outside home falls back to home with a log line and a Settings warning
 * rather than widening the scope.
 *
 * `opts.homeOverride` is a test-only seam: passing an explicit "home" lets
 * cross-platform unit tests stand up a tmpdir, treat it as $HOME, and
 * assert outside-home rejection deterministically on every platform.
 * Mirrors the `refreshExistingSkillIfStale(opts: { homeOverride? })` pattern in
 * `src/server/integrations/apply.ts`. Production callers leave it unset
 * and get `os.homedir()`. */
export function resolveRouteCwd(
  candidate: string,
  opts: { homeOverride?: string } = {},
): string | null {
  const verdict = classifyRouteCwd(candidate, opts);
  return verdict.ok ? verdict.cwd : null;
}

/**
 * `resolveRouteCwd` with the refusal's reason (#1822 item 4a), from ONE
 * resolution: `unresolvable` when `resolveSafeCwd` refuses (syntactically
 * rejected, missing, not a directory) or home itself cannot be canonicalized;
 * `outside-home` when it resolves to a directory home does not contain. The
 * reason only chooses Settings' warning text, but deriving it from a second
 * realpath would be the two-answers-must-agree shape `persistRequestedCwd`
 * documents, so it is not.
 */
export function classifyRouteCwd(
  candidate: string,
  opts: { homeOverride?: string } = {},
): { ok: true; cwd: string } | { ok: false; reason: WorkingDirectoryIgnored["reason"] } {
  const safe = resolveSafeCwd(candidate);
  if (safe === null) return { ok: false, reason: "unresolvable" };
  let homeReal: string;
  try {
    homeReal = fs.realpathSync(opts.homeOverride ?? os.homedir());
  } catch {
    return { ok: false, reason: "unresolvable" };
  }
  return homeConfines(homeReal, safe)
    ? { ok: true, cwd: safe }
    : { ok: false, reason: "outside-home" };
}

/** Async twin of `resolveRouteCwd` — see `resolveSafeCwdAsync` for why the
 * async pair exists and how the two are kept from diverging. */
export async function resolveRouteCwdAsync(
  candidate: string,
  opts: { homeOverride?: string } = {},
): Promise<string | null> {
  const safe = await resolveSafeCwdAsync(candidate);
  if (safe === null) return null;
  let homeReal: string;
  try {
    homeReal = await realpathJs(opts.homeOverride ?? os.homedir());
  } catch {
    return null;
  }
  return homeConfines(homeReal, safe) ? safe : null;
}

/**
 * Do two canonical paths name the same directory?
 *
 * Extracted from `sessionCwdMatches` so the case-fold rule has exactly one
 * home. Node's JS `realpathSync` does not case-normalize on Windows, so two
 * realpath'd strings for one directory can still differ by case — the fold is
 * load-bearing, not defensive. `platform` is injectable for the same reason it
 * is on `sessionCwdMatches`: CI's `check` runs ubuntu-only.
 */
export function samePath(
  a: string,
  b: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}
