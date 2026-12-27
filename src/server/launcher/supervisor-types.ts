/**
 * What `createSupervisor` returns and reports: the `Supervisor`, its status
 * and results, its internal record shapes and the two refusal errors.
 * Declarations only, pinned like supervisor-options.ts.
 */
import type { ClaudeCodeIntegration } from "../../shared/integrations/contract.js";
import type {
  ActionsUnchecked,
  LauncherErrorCode,
  LauncherSettings,
  LauncherSettingsPatch,
  LauncherStandby,
  StartRefusal,
  TandemClaudeAfterSetup,
  WorkingDirectoryIgnored,
} from "../../shared/launcher/contract.js";
import type { AiRefusal } from "../license/ai-refusal.js";
import type { SpawnBind } from "../sessions/owner-handle-bind.js";
import type { RunFileReadBackReason } from "./run-files.js";
import type { StartOrWakeCause, TandemPresenceSeam } from "./supervisor-options.js";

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

/**
 * One spawn's owner-handle state and run files (#2358 PR 3a, R4.1). Exists only
 * while ownership is on. `discard` is its teardown (R4.3): idempotent, and it
 * ends ONLY this spawn — its handle stops binding, its transports stop counting
 * as bound, its run files are deleted. Moves no transport and no document.
 */
export interface SpawnRun {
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
export type TeardownCause =
  | "deliberate"
  | "sign-in"
  | "account"
  | "start-refused"
  | "fault"
  | "child-error";

/**
 * One spawn's run state for presence (#2358 PR 3b-1, R1.1; Rulings C, F4).
 * Created flag on at `child = spawned`, numbered in order; 3a's bind state and
 * `SpawnRun` stay as they are. Outlives 3a's `endSpawn`: the judgement never
 * reads the bind state, which a spawn's `discard` has already ended by the time
 * its exit handler runs.
 */
export interface SpawnRecord {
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

/** A start the local period held (#1123 A2, R4.1). `work` is a start
 * start-or-wake owed for Tandem's Claude's own work (#2358 piece 36), kept
 * apart from a chat's `message` start because the switch back decides it by
 * its own rule (`onLocalPeriodChange`). */
export type HeldStart = "boot" | "crash" | "licence" | "message" | "work";

/** Which held kind a start for a message or for waiting work records. */
export type HeldAs = Extract<HeldStart, "message" | "work">;

export interface SpawnPlan {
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
  /** The user chose to carry on under another sign-in (#2727). Set for the one
   * spawn that choice starts, so the next switch asks again. */
  allowAccountSwitch?: boolean;
}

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
  /**
   * The user's "Carry on with this conversation" after an account switch
   * (#2727): resume the saved conversation, in its own folder, letting Claude
   * Code send it under the sign-in it uses now. Refuses, changing nothing,
   * unless that question is open, and refuses rather than start a fresh
   * conversation when the saved one can no longer be resumed.
   */
  carryOnAfterAccountSwitch(): Promise<RespawnResult>;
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
   * After a setup-wizard Apply (#2197; `onClaudeCodeApplied`): refresh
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
  /** The safety check was turned back on and that is not saved, so the file
   * still says it is skipped. */
  safetyCheckForcedOn(): boolean;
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
   * `held-by-local-model` (#1123 A2): a message start held by the local period.
   * `no-account-question`, `conversation-unavailable` (#2727): only from
   * `carryOnAfterAccountSwitch`. */
  | {
      spawned: false;
      why:
        | "no-integration"
        | "cli-unusable"
        | "shutting-down"
        | "held-by-local-model"
        | "no-account-question"
        | "conversation-unavailable";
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
      /** Why Claude Code refused the last start (#2339) — see `LauncherStatus`. */
      startRefusal?: StartRefusal;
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
      /** Some actions could not be safety-checked (#2387, #2678) — see
       * `LauncherStatus`. */
      actionsUnchecked?: ActionsUnchecked;
      /** Never set: a running supervisor has, by construction, no pending
       * fatal error. Present as an explicit `undefined` so `status.lastError`
       * type-checks on the un-narrowed union. */
      lastError?: undefined;
    };

/** Contents of `launcher-session.json`. */
export interface SavedSession {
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
