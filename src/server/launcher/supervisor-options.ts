/**
 * What `createSupervisor` is handed: its options and the seams `index.ts`
 * wires. Declarations only, apart from the `START_OR_WAKE_CAUSES` set;
 * `tests/server/ownership-source-pins.test.ts`
 * holds this file to that, because the lists of who names an entry point
 * leave it out.
 */
import type { TandemEvent } from "../../shared/events/types.js";
import type { AiRefusal } from "../license/ai-refusal.js";
import type { LauncherFacts } from "../ownership/decision-types.js";
import type { AcpPeriod } from "./acp-hold.js";
import type { PluginListLookup, RunFileAcl } from "./run-files.js";
import type { LauncherSettingsRead } from "./settings.js";

export interface SupervisorOpts {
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
   * `./mcp/server.js`, which supervisor.ts must not pull in. `index.ts` wires it to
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
   * which supervisor.ts must not import; `index.ts` wires it. The default is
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
   * its transport sends none (`onTandemReply` in `chat/writes.ts`, wired in
   * `index.ts`; supervisor.ts must not import the MCP layer). That is how the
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
   * lives in `models/`, which supervisor.ts does not import; `index.ts` wires
   * it. The default is never held — today's behaviour.
   */
  localPeriod?: {
    held: () => boolean;
    subscribe: (
      cb: (change: { to: "local" } | { to: "claude"; asked: boolean }) => void,
    ) => () => void;
  };
  /** ADR-060: holds Claude auto-start/wake and presence while a managed ACP agent is selected. */
  acpPeriod?: AcpPeriod;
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
export const START_OR_WAKE_CAUSES: ReadonlySet<string> = new Set<StartOrWakeCause>([
  "document",
  "message",
  "solo-release",
  "mode-known",
  "user-annotation",
  "departure",
]);

/** Why the latest spawn was judged failed to bind (R1.6). */
export type FailedBindReason = "window-expired" | "no-run-files" | "torn-down-unbound";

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
