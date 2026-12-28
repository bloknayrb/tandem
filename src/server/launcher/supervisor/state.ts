/**
 * `SupervisorState`: everything the supervisor's functions share. One object per
 * `createSupervisor` call, always named `sup`. Also the `up` table, the three calls that run
 * upward in the layer order.
 *
 * Part of the launcher supervisor, which was one file until the tech-debt plan's step D4:
 * `../supervisor.ts` holds `createSupervisor` and the overview, and
 * `tests/server/launcher/supervisor-module-layers.test.ts` holds the layer order
 * (a file imports only files below it) and how the state objects may be used.
 */

import { type ChildProcess } from "node:child_process";
import { resolveClaudeLaunch } from "../../../shared/integrations/detect-claude-cli.js";
import {
  type ActionsUnchecked,
  GREETING_REPLY_WINDOW_MS,
  type LauncherErrorCode,
  type LauncherSettings,
  type LauncherStandby,
  type StartRefusal,
  type WorkingDirectoryIgnored,
} from "../../../shared/launcher/contract.js";
import { isStoreLockHeld } from "../../annotations/store.js";
import { type AiRefusal, aiRefusal } from "../../license/ai-refusal.js";
import { listInstalledTandemPluginKeys, realRunFileAcl } from "../run-files.js";
import { readLauncherSettings } from "../settings.js";
import type { SupervisorOpts } from "../supervisor-options.js";
import { type FailedBindReason, type StartOrWakeCause } from "../supervisor-options.js";
import {
  BIND_WINDOW_MS,
  EXIT_STREAM_DRAIN_MS,
  PRESENCE_SETTLE_MS,
  RESTART_BACKOFFS_MS,
  RESUME_CONFIRM_MS,
  TURN_RECEIPT_MS,
  WAKE_LATCH_MAX_MS,
} from "../supervisor-timing.js";
import { type HeldStart, type SpawnRecord } from "../supervisor-types.js";
import { defaultSubscribeDuringGap, defaultSubscribeToEvents } from "./events.js";

import type { scheduleRestart } from "./run.js";
import type { setStandby } from "./standby.js";
import type { stopByChoice } from "./stop.js";

/** A supervisor function as its callers see it once `sup` is bound. */
type Bound<F> = F extends (sup: SupervisorState, ...args: infer A) => infer R
  ? (...args: A) => R
  : never;

/** The three calls that run upward in the layer order (a restart after an exit,
 *  the idle stop, and entering standby). A lower file calls them here; a file at
 *  or above the function imports it. Importing upward would make an import loop
 *  (`tests/docs/import-cycles.test.ts`). */
export interface SupervisorUpCalls {
  scheduleRestart: Bound<typeof scheduleRestart>;
  stopByChoice: Bound<typeof stopByChoice>;
  setStandby: Bound<typeof setStandby>;
}

/** Holds what the field initialisers below read: a parameter property of the
 *  class itself would be assigned after them. */
class SupervisorBase {
  constructor(
    readonly opts: SupervisorOpts,
    readonly up: SupervisorUpCalls,
  ) {}
}

/** Everything the supervisor's functions share: one object per
 *  `createSupervisor` call. Each field was a variable of that closure; the
 *  functions under `supervisor/` take the object as `sup`. Only
 *  `createSupervisor` constructs it. */
export class SupervisorState extends SupervisorBase {
  readonly subscribeToEvents = this.opts.subscribeToEvents ?? defaultSubscribeToEvents;
  readonly subscribeDuringGap = this.opts.subscribeDuringGap ?? defaultSubscribeDuringGap;
  readonly wakeLatchMs = this.opts.wakeLatchMs ?? WAKE_LATCH_MAX_MS;
  // The command and the usable probe are one reading (#2199): a probe that
  // could say "usable" while the spawn has nothing to run (or the reverse) is
  // the #1273 crash loop with a Restart that cannot help.
  readonly resolveCommand = this.opts.resolveClaudeCommand ?? (() => resolveClaudeLaunch().command);
  readonly probeCliUsable = this.opts.probeCliUsable ?? (() => this.resolveCommand() !== null);
  readonly reportDeliveryTrip = this.opts.reportDeliveryTrip ?? (() => {});
  readonly turnReceiptMs = this.opts.turnReceiptMs ?? TURN_RECEIPT_MS;
  readonly resumeConfirmMs = this.opts.resumeConfirmMs ?? RESUME_CONFIRM_MS;
  readonly backoffResetMs = this.opts.backoffResetMs ?? RESUME_CONFIRM_MS;
  readonly exitStreamDrainMs = this.opts.exitStreamDrainMs ?? EXIT_STREAM_DRAIN_MS;
  readonly restartBackoffs = this.opts.restartBackoffsMs?.length
    ? this.opts.restartBackoffsMs
    : RESTART_BACKOFFS_MS;
  readonly decideRefusal = this.opts.aiRefusal ?? aiRefusal;
  readonly getBoundMcpAddress = this.opts.getBoundMcpAddress ?? (() => null);
  readonly storeLockHeld = this.opts.storeLockHeld ?? isStoreLockHeld;
  readonly runFileAcl = this.opts.runFileAcl ?? realRunFileAcl;
  readonly listInstalledPlugins = this.opts.listInstalledPlugins ?? listInstalledTandemPluginKeys;
  /** The boot sweep runs once per supervisor (R1.9). */
  runFilesSwept = false;
  /** Run-file deletions still in flight (#2358 PR 3a review, item 9). A
   * spawn's teardown deletes without waiting; `stop()` (shutdown) awaits these
   * so a normal quit leaves no run file, and no dead handle, on disk. */
  readonly pendingRunFileDeletes = new Set<Promise<void>>();
  readonly readSettings =
    this.opts.readSettings ?? (() => readLauncherSettings(this.opts.integrationsBase));
  readonly idleMinuteMs = this.opts.idleMinuteMs ?? 60_000;
  readonly subscribeDuringStandby = this.opts.subscribeDuringStandby ?? defaultSubscribeDuringGap;
  readonly otherAiAttached = this.opts.otherAiAttached ?? (() => false);
  readonly greetingMarker = this.opts.greeting ?? { isOwed: () => false, markDone: async () => {} };
  readonly greetingWindowMs = this.opts.greetingWindowMs ?? GREETING_REPLY_WINDOW_MS;
  readonly bindWindowMs = this.opts.bindWindowMs ?? BIND_WINDOW_MS;
  readonly presenceSettleMs = this.opts.presenceSettleMs ?? PRESENCE_SETTLE_MS;
  /**
   * The automatic starts the local period held (#1123 A2, R4.1), run once at
   * the user's switch back (R5.1) and turned into the `awaiting-start`
   * standby by an unasked one (R5.4). Cleared by every spawn.
   */
  readonly heldStarts = new Set<HeldStart>();
  /** The standby now set was set by a local-period hold, not by the user or
   *  the start mode — so a setup Apply, which is honoured like Start (R4.1),
   *  does not read it as a choice to hold. Cleared with the standby. */
  standbyByLocalPeriod = false;
  /** Bumped by every switch of who answers chat, so a start queued at the
   *  user's switch back can tell that a later switch happened while it waited
   *  for the op lock (review item 5). */
  localSwitchCount = 0;
  /**
   * Why Tandem's Claude is not running when nothing went wrong (#2195), or
   * undefined. Set by `stopByChoice` and by a start the settings held back;
   * cleared by every spawn, beside `lastError`.
   */
  standby: LauncherStandby | undefined;
  /**
   * The last settings read (or write) that was not a fallback, or null before
   * the first. A later read that fails reuses it rather than the fallback: the
   * file being unreadable for a moment says nothing about what the user chose,
   * and the fallback's `on-click` would otherwise leave a crashed `auto` Claude
   * down, or its `always` would cancel an idle lifetime. Only a read with
   * nothing to fall back on — the first one, at boot — takes the fallback.
   */
  lastGoodSettings: LauncherSettings | null = null;
  /** Bumped by every save, so a read that began before one cannot put the
   * older values back over it. */
  settingsGeneration = 0;
  /** The user turned `skipSafetyCheck` off and it could not be saved. */
  safetyCheckForcedOn = false;
  /** Was the current child started with the check skipped? */
  spawnedSkippingCheck = false;
  /**
   * The licence refusal that left the launcher down, or null. Authoritative
   * on its own, even when `lastError` holds another code (see
   * `recordLicenceRefusal`). Cleared by a spawn and by `resumeAfterLicence`.
   */
  lastRefusal: AiRefusal | null = null;
  child: ChildProcess | null = null;
  /** The last process to become `child`. Unlike `child`, never nulled by an
   * exit, so an exit verdict that waited for its streams (#2358 S2) can tell
   * whether another spawn started in the meantime. */
  latestSpawned: ChildProcess | null = null;
  /** The current spawn's exit verdict still waiting for its streams to end
   * (#2358 S2; a superseded spawn's never takes this slot),
   * settled when it has run. `buildPlan` awaits it before reading the saved
   * session, so the next spawn never resumes a session that verdict clears.
   * Bounded by `exitStreamDrainMs`. */
  pendingExitVerdict: Promise<void> | null = null;
  currentCwd: string | undefined;
  currentSessionId: string | undefined;
  /** Wall-clock start of the current spawn. Lets the status route tell this
   * child's MCP connection from a previous one resumed under the same UUID. */
  currentSpawnedAt: number | undefined;
  currentResuming = false;
  /** See `SpawnPlan.workingDirectoryIgnored`. Set per spawn in `spawnOnce`. */
  lastSpawnIgnoredWorkingDirectory: WorkingDirectoryIgnored | undefined;
  stopRequested = false;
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
  userStopped = false;
  /**
   * Bumped by every `stopInternal`, so both a user `stop()` and a
   * `relaunch`/`startFresh` advance it (#2125). An unlocked restart compares it
   * across its awaits to learn that a stop or relaunch passed through while it
   * was suspended. `stopRequested` cannot answer that: `respawn` raises it and
   * then lowers it again before its own spawn, so a restart that slept across
   * a relaunch reads it as never having been raised.
   */
  stopEpoch = 0;
  restartIndex = 0;
  /** Starts and relaunches in progress, for `restartPending` (#2180). A count,
   * because an unlocked crash restart can overlap a locked `start()`. */
  launching = 0;
  /** The last plan's answer to "is there a launchable claude-code entry?"
   * (#2180). `undefined` until a plan has been built. Written only by
   * `buildPlan`, so a status poll never reads the integrations store. */
  configured: boolean | undefined;
  /** When the current spawn was ended for refusing turns, if it was. Cleared
   * at each spawn. See `DELIVERY_KILL_EXIT_GRACE_MS`. */
  deliveryKillAt: number | undefined;
  restartTimer: NodeJS.Timeout | null = null;
  /** Confirmation timer for the active spawn. Set in spawnOnce, cancelled in
   * stopInternal and the exit handler. Module-scoped so stopInternal can
   * cancel it if the user-stops the process before it confirms. */
  confirmTimer: NodeJS.Timeout | null = null;
  /** Consecutive resumes of `sessionId` that died unconfirmed by a non-zero
   * exit that was neither an intentional kill of ours (fault kills count) nor
   * explained by the no-conversation message, whatever the code
   * (`isUncommandedResumeDeath`). Feeds
   * `shouldClearSession`'s one-retry allowance. Reset by a confirmed resume of
   * that id, by a fresh spawn, when the session is cleared, and by an explicit
   * user Start or Restart (`resetCrashAllowance`), so only back-to-back
   * automatic retries count as consecutive. In memory only: a Tandem restart
   * is a human-paced retry, not the loop this bounds. */
  uncommandedDeaths: { sessionId: string; count: number } | null = null;
  /** Reapers the supervisor ended on purpose (`commandKill`). Read by the exit
   * handler as `shouldClearSession`'s `commandedKill`. */
  readonly commandedKills = new WeakSet<ChildProcess>();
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
  activeTurnDelivery: {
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
  wakeOwedAcrossSpawns = false;
  /** Bumped by every user `stop()`. A spawn records it at teardown, so a
   * failed-write callback that lands after a LATER stop cannot re-raise the
   * `wakeOwedAcrossSpawns` that stop cleared (#1866). */
  userStopCount = 0;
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
  gapUnsubscribe: (() => void) | null = null;
  /** The Claude session ids of every child this supervisor has spawned, kept
   * across their stops, so `otherAiAttached` can tell their leftover MCP
   * entries from another AI's (#2196). A start-fresh changes the id, and the
   * replaced child's entry still looks live for a minute. */
  readonly ownChildSessionIds = new Set<string>();
  /** Raised synchronously by the public `stop()` — shutdown — and lowered by
   * `start()`. While up, no message starts Claude, whatever lands on the lock
   * after it — including an Off that re-arms the standby watch (#2196). */
  shuttingDown = false;
  /** Bumped with `shuttingDown` by every `stop()` (#2358 PR 3a, Ruling M):
   * the relaunch path re-checks "a shutdown began during this relaunch" by
   * comparing it with its value at `stopAndSpawn`'s entry, so a relaunch after
   * an earlier `stop()` is unchanged. */
  shutdownCount = 0;
  /** The boot found the v1.0 walkthrough owed (#2198), whatever the start
   * mode: an `awaiting-start` standby is then the walkthrough's to release, if
   * the mode is automatic by the time the user confirms. Cleared by the first
   * `startAfterSetup`, which is the confirm (Keep or Apply). */
  walkthroughHold = false;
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
  greeting: {
    phase: "pending" | "answered" | "unanswered";
    sentAt: number;
    /** The user's chat when the turn was written (#2227), or null when it
     * could not be read — which never tags a reply as the greeting. */
    userChatAtStart: { ids: ReadonlySet<string>; unread: boolean } | null;
  } | null = null;
  greetedThisProcess = false;
  /** A greeting turn's child crashed before the turn ended: no further greeting
   * in this process, so a crash loop cannot re-send it on every restart. The
   * next Tandem launch tries again (the marker is still owed). */
  greetingCrashedThisProcess = false;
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
  standbyUnsubscribe: (() => void) | null = null;
  /** A message's start — the pass today's arm owes — is queued on the op lock
   * or running (#2196). One at a time: a burst records its owed wake and
   * leaves the queued start to answer it. Counts toward `restartPending`, so
   * the status reads "Starting" from the moment the message lands rather than
   * once the lock frees up. Raised only by the standby watch, as it queues
   * that pass, and lowered only by that pass's own `finally` (#2358 PR
   * 3b-2b1a, R3.2): a start-or-wake pass never reads or lowers it, so a chat
   * reads as Starting until its own pass ends, whatever ran before it. */
  messageStartQueued = false;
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
  passesQueued = 0;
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
  startOrWakeOwed = false;
  /** The cause of the latest `startOrWake` that joined a pass, for the pass's
   *  log line only (R2.1). */
  startOrWakeCause: StartOrWakeCause | "other" | undefined;
  /** Start passes that reached the lock, flag on only: test diagnostics. */
  startPasses = 0;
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
   * by `buildPlan`, because this object does not outlive Tandem: quit before
   * signing in, and the next launch's supervisor would otherwise resume the
   * kept session with the flag false, write nothing, and read as ready with no
   * sign-in prompt until some unrelated wake finally drew the refusal.
   */
  loginRecheckOwed = false;
  /** Circuit-breaker timestamps of recent restart attempts. */
  recentAttempts: number[] = [];
  /** True once the breaker has tripped — supervisor refuses further restarts. */
  breakerTripped = false;
  /**
   * Consecutive spawns this supervisor ended because the child stopped
   * accepting turns (#1868). No time window, unlike `recentAttempts`: 3 means
   * the same failure on three successive children, however slowly they came.
   * Reset only by a `result` envelope (proof of healthy delivery) or a user
   * relaunch/startFresh.
   */
  deliveryKillStreak = 0;
  readonly DELIVERY_KILL_LIMIT = 3;
  /** Serializes start / stop / relaunch so concurrent callers don't race the
   * child handle. Each public method takes this lock; reentrant calls within
   * the same task chain (e.g. relaunch → stop → spawn) sequence naturally
   * because relaunch awaits stop before chaining. */
  opLock: Promise<void> = Promise.resolve();
  /** Last fatal error message — surfaced via status() when running=false. */
  lastError: LauncherErrorCode | undefined;
  /** The current child's last API error was a 403 (`accessErrorOf`), and no
   * turn has succeeded since. Not a `lastError`: that is a stopped Claude's
   * diagnosis, and this one keeps running. Cleared by every spawn. */
  accessDenied = false;
  /** Some of the current child's actions could not be safety-checked (#2387,
   * #2678) — see `noteUncheckedActions`. Cleared by every spawn. */
  actionsUnchecked: ActionsUnchecked | undefined;
  /** Why Claude Code refused the latest start (#2339), or null once a start
   * got further than that. Written by `settleStartRefusal`, and dropped by any
   * stop (`stopInternal`), a relaunch's included. */
  startRefusal: StartRefusal | null = null;
  /** The latest spawn's run started (its first bind, R2.8) and it has not been
   *  judged failed to bind since (R1.5). False at boot. Nothing else moves it:
   *  Off, idle-stop, a crash-resume and a relaunch keep it (decision 7). */
  lastRunBound = false;
  /** The latest run was judged failed to bind and no run has started since
   *  (#2358 PR 3b-2e1): what `status()` reports as `bindFailed`. Set only by
   *  `failBind` (so flag on only), cleared only by a run start. Unlike
   *  `lastRunBound`, false at boot, so a run not yet judged reports nothing. */
  bindFailedLatch = false;
  /** `onFactsChanged` listeners (#2358 PR 5a-3), and whether a notice is queued. */
  readonly factsListeners = new Set<() => void>();
  factsNotifyQueued = false;
  /** Every spawn that reached `child = spawned` (flag on), numbered in order. */
  spawnRecordSeq = 0;
  /** The spawn record with the highest number: the latest spawn (Terms). */
  latestRecord: SpawnRecord | null = null;
  /** 3a's spawn serial (`run.bind.serial`) → that spawn's record, so
   *  `onFirstBind` (created before the record) can reach it. Filled at
   *  `child = spawned`, dropped at the spawn's teardown. */
  readonly recordBySerial = new Map<number, SpawnRecord>();
  /** Amendment 3 (Rulings B, F3): set by a recompute that finds presence
   *  false because the breaker is tripped or an error stands with no restart
   *  underway; cleared only at a run start. */
  presenceErrorLatch = false;
  /** The last value announced to subscribers (R2.7's `isPresent`). */
  announcedPresent = false;
  presenceRecomputeQueued = false;
  /** The 5-second settle (R2.4), or null. */
  settleTimer: NodeJS.Timeout | null = null;
  /** The `needs-login` trip asked for its not-present at once (amendment 2,
   *  identified by its site). Read and cleared by the next recompute. */
  tripAtOnce = false;
  /** Raised by `stop()` (shutdown), lowered only by a `start()` that began
   *  after the latest `stop()` (R2.3's shutdown rule). */
  presenceSuppressed = false;
  presenceRecomputes = 0;
  readonly presenceListeners = new Set<(present: boolean) => void>();
  readonly runStartListeners = new Set<() => void>();
  readonly spawnStartedListeners = new Set<(spawn: { n: number; sessionId: string }) => void>();
  readonly failedBindListeners = new Set<(reason: FailedBindReason) => void>();
}
