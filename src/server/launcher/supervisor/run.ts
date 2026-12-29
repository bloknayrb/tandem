/**
 * Starting: the restart schedule, `startInternal`, and `planAndSpawn`, which holds a start's
 * licence admission.
 *
 * Part of the launcher supervisor, which was one file until the tech-debt plan's step D4:
 * `../supervisor.ts` holds `createSupervisor` and the overview, and
 * `tests/server/launcher/supervisor-module-layers.test.ts` holds the layer order
 * (a file imports only files below it) and how the state objects may be used.
 */

import { type ChildProcess } from "node:child_process";
import { type LauncherSettings } from "../../../shared/launcher/contract.js";
import { IntegrationsMalformedError } from "../../integrations/storage.js";
import { ownershipEnabled } from "../../ownership-flag.js";
import {
  CIRCUIT_BREAKER_MAX_ATTEMPTS,
  CIRCUIT_BREAKER_WINDOW_MS,
  TRANSIENT_READ_CODES,
} from "../supervisor-timing.js";
import {
  type HeldAs,
  type HeldStart,
  RunFileGuardError,
  type SpawnRun,
} from "../supervisor-types.js";
import {
  cancelRestartTimer,
  recordLicenceRefusal,
  setBreakerTripped,
  setLastError,
  setLaunching,
  setRestartTimer,
  withLock,
} from "./flags.js";
import { walkthroughOwedAtBoot } from "./greeting-state.js";
import { armGapWatch, holdInStandby, recordHeldStart, startHeld } from "./holds.js";
import { buildPlan, prepareRun, sweepRunFilesOnce } from "./plan.js";
import { recomputePresence } from "./presence.js";
import {
  idleMsFor,
  latestSettings,
  probeCliUsableFailOpen,
  readSettingsNow,
  recordCliUnusable,
} from "./settings-io.js";
import { spawnOnce } from "./spawn.js";
import { type SupervisorState } from "./state.js";

export function scheduleRestart(sup: SupervisorState): void {
  // Already given up — nothing to schedule, and re-entering would re-run the
  // trip branch's probe. One failed spawn can reach here TWICE: the "error"
  // and "exit" handlers both call this. Both calls are behind a `wasCurrent`
  // identity guard (the "error" handler's since #2145), so a superseded
  // spawn never reaches here; this return stays as defence in depth.
  if (sup.breakerTripped) return;
  cancelRestartTimer(sup);

  // Circuit breaker: drop attempts older than the window, then check count.
  const now = Date.now();
  sup.recentAttempts = sup.recentAttempts.filter((t) => now - t < CIRCUIT_BREAKER_WINDOW_MS);
  sup.recentAttempts.push(now);
  if (sup.recentAttempts.length > CIRCUIT_BREAKER_MAX_ATTEMPTS) {
    setBreakerTripped(sup, true);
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
    const cliUsable = probeCliUsableFailOpen(sup, "a plain crash loop");
    const crashLoop = sup.startRefusal === null ? "circuit-open" : "start-refused";
    setLastError(sup, cliUsable ? crashLoop : "cli-unusable");
    console.error(
      `[Launcher] Circuit breaker tripped: ${sup.recentAttempts.length} restart attempts in ${CIRCUIT_BREAKER_WINDOW_MS}ms — giving up. ${
        cliUsable
          ? "Restart Tandem to retry."
          : "The Claude CLI is missing or cannot be started — check the integration setup."
      }`,
    );
    return;
  }

  const delay = sup.restartBackoffs[Math.min(sup.restartIndex, sup.restartBackoffs.length - 1)];
  sup.restartIndex++;
  console.error(`[Launcher] Restarting Claude in ${delay}ms (attempt ${sup.restartIndex})`);
  setRestartTimer(
    sup,
    setTimeout(() => {
      setRestartTimer(sup, null);
      // Nothing awaits this promise, so a rejection here is an
      // unhandledRejection, and `index.ts` exits the whole server on one
      // (#2125). Caught at this site rather than inside `startInternal`
      // because `start()`'s caller relies on the throw to report a failed boot.
      // The epoch is read at fire time; a stop before then cleared this timer.
      const epoch = sup.stopEpoch;
      startInternal(sup, epoch).catch((err: unknown) => onRestartFailed(sup, err, epoch));
    }, delay),
  );
}

/** A crash restart's `buildPlan` threw: `integrations.json` could not be
 * read or did not validate. MUST be total, because it runs in the `.catch`
 * whose whole job is that nothing escapes. */
export function onRestartFailed(sup: SupervisorState, err: unknown, epoch: number): void {
  if (epoch !== sup.stopEpoch || sup.child !== null) {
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
  if (sup.breakerTripped) {
    console.error("[Launcher] Restart plan read failed after the breaker tripped:", err);
    return;
  }
  const code = (err as { code?: unknown } | null)?.code;
  const halfWritten = err instanceof IntegrationsMalformedError;
  if (halfWritten || (typeof code === "string" && TRANSIENT_READ_CODES.has(code))) {
    // Antivirus or a sync client holding the file, or another program halfway
    // through writing it (#2145): usually over in a moment,
    // so it takes the crash loop's backoff and breaker. A lock that persists
    // usually trips the breaker, though a loop already at the longest backoff
    // can stay under its window and keep retrying, as any crash loop can.
    console.error("[Launcher] Restart could not read integrations.json — retrying:", err);
    scheduleRestart(sup);
    if (sup.breakerTripped) {
      console.error("[Launcher] Giving up: integrations.json stayed unreadable");
    }
    return;
  }
  // A future schema, a file that fails validation, or an errno a retry
  // cannot fix (EISDIR, ENOTDIR…): the user's Restart awaits `buildPlan` and
  // shows the real message.
  setLastError(sup, "spawn-failed");
  console.error("[Launcher] Restart failed — staying down until Restart:", err);
}

/** Internal start without lock acquisition — called by scheduleRestart,
 * `resumeAfterLicence` and the public `start()` wrapper. `epoch` is the
 * `stopEpoch` this start belongs to; the restart timer passes the one its
 * failure handler checks. */
export async function startInternal(
  sup: SupervisorState,
  epoch = sup.stopEpoch,
  known?: LauncherSettings,
  kind: Exclude<HeldStart, HeldAs> = "crash",
): Promise<void> {
  // Counted for `restartPending` (#2180). The restart timer nulls itself and
  // calls this synchronously, so no status poll lands between the two.
  setLaunching(sup, sup.launching + 1);
  try {
    await planAndSpawn(sup, epoch, known, kind);
  } finally {
    setLaunching(sup, sup.launching - 1);
  }
}

/** `known`: settings the caller already read (boot), so they are not read
 * twice. */
async function planAndSpawn(
  sup: SupervisorState,
  epoch: number,
  known: LauncherSettings | undefined,
  kind: Exclude<HeldStart, HeldAs>,
): Promise<void> {
  if (sup.child) return;
  if (sup.breakerTripped) return;
  sup.stopRequested = false;
  sup.userStopped = false;
  // Covers the boot window, and a start after a user stop, from here to the
  // spawn's own subscribe (#2181). After the `child` check, never before it:
  // arming beside a live spawn would owe its successor a duplicate wake.
  armGapWatch(sup);
  const settings = known ?? (await readSettingsNow(sup));
  const plan = await buildPlan(sup, undefined, kind !== "boot");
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
  if (sup.stopRequested || epoch !== sup.stopEpoch) {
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
  if (sup.breakerTripped) {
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
  if (sup.child !== null) {
    console.error("[Launcher] A Claude started while building the spawn plan — not spawning");
    return;
  }
  // Off holds every non-user start (#2195) — boot, a crash restart, a
  // licence resume — so a Claude the user turned off never comes back on its
  // own. After the re-checks above, so a stop that passed through during the
  // reads still wins. (`on-click` holds only boot; `start()` decides that.)
  if (settings.startMode === "off") {
    holdInStandby(sup, "off");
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
  const refusal = sup.decideRefusal();
  if (refusal) {
    if (sup.child === null) {
      recordLicenceRefusal(sup, refusal);
      console.error("[Launcher] Not starting Claude Code: AI features are unlicensed");
    }
    return;
  }
  const claudeBin = sup.resolveCommand();
  if (claudeBin === null) {
    recordCliUnusable(sup, "Starting Claude");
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
  if (startHeld(sup)) {
    recordHeldStart(sup, kind);
    return;
  }
  // The run files (#2358 PR 3a), ownership on only. The write is the first
  // await between planning and `spawn` (R1.8), so everything re-checked after
  // `buildPlan`'s await is re-checked again after it, plus `child` and
  // `shuttingDown`. Keyed on the flag, never on whether the write succeeded:
  // a failed write awaited too, and a stop can have landed during it.
  let run: SpawnRun | null = null;
  if (ownershipEnabled()) {
    run = await prepareRun(sup, plan, claudeBin);
    const why =
      sup.child !== null
        ? "a Claude started meanwhile"
        : sup.stopRequested || epoch !== sup.stopEpoch
          ? "a stop or relaunch was requested"
          : sup.breakerTripped
            ? "the breaker tripped"
            : // Raw: every caller that reaches here after a `stop()` either
              // lowered it first (a locked `start()`) or is caught by the
              // epoch above (a crash restart).
              sup.shuttingDown
              ? "Tandem is shutting down"
              : null;
    const lateRefusal = why === null ? sup.decideRefusal() : null;
    if (why !== null || lateRefusal !== null) {
      run?.discard();
      if (lateRefusal !== null && sup.child === null) recordLicenceRefusal(sup, lateRefusal);
      console.error(
        `[Launcher] Not spawning: ${why ?? "AI features are unlicensed"} while the run files were written`,
      );
      return;
    }
    // The local period may have begun during the write: the start is held,
    // and what the write made is discarded first (its handle stops binding,
    // its files are deleted), so a held start leaves neither behind.
    if (startHeld(sup)) {
      run?.discard();
      recordHeldStart(sup, kind);
      return;
    }
  }
  try {
    const spawned = await spawnOnce(
      sup,
      plan,
      idleMsFor(sup, latestSettings(sup, settings)),
      claudeBin,
      run,
    );
    armBackoffReset(sup, spawned);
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
    if (sup.child === null && sup.lastError === undefined && sup.restartTimer === null) {
      setLastError(sup, "spawn-failed");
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
export function armBackoffReset(sup: SupervisorState, spawned: ChildProcess): void {
  const timer = setTimeout(() => {
    if (sup.child === spawned) sup.restartIndex = 0;
  }, sup.backoffResetMs);
  // Never cleared (a late fire is a no-op by the check above), so it must
  // not be what keeps the process alive.
  timer.unref?.();
}

export async function start(sup: SupervisorState): Promise<void> {
  sup.shuttingDown = false;
  // #2358 PR 3b-1, R2.3: only a start that began after the latest `stop()`
  // lifts the presence suppression, on every return.
  const stopsAtEntry = sup.shutdownCount;
  return withLock(sup, async () => {
    try {
      if (sup.child || sup.breakerTripped) return;
      // The settings read counts as launching, so a status poll during it
      // reads "starting" rather than a plain stopped launcher with a Restart
      // button (#2180). It is one small file, so that window is milliseconds.
      let settings: LauncherSettings;
      setLaunching(sup, sup.launching + 1);
      try {
        settings = await readSettingsNow(sup);
      } finally {
        setLaunching(sup, sup.launching - 1);
      }
      // Leftover run files from an earlier run (#2358 PR 3a, R1.9), before
      // this supervisor's first spawn. Ownership on and store lock held only.
      if (ownershipEnabled()) await sweepRunFilesOnce(sup);
      sup.walkthroughHold = walkthroughOwedAtBoot(sup);
      // The walkthrough hold (#2198) is the on-click hold: the same standby, so
      // a message sent meanwhile still starts Claude (#2196) and Start is one
      // click away; the walkthrough's confirm is what releases it.
      if (settings.startMode !== "auto" || sup.walkthroughHold) {
        // The boot hold (#2195). The standby is set BEFORE the plan read, so
        // no poll lands on a plain stopped launcher in between; the plan still
        // runs, for `configured` alone — a user with no integration yet reads
        // as not-configured, and this standby decides their chip once the
        // wizard writes one (`startAfterSetup`, which holds rather than
        // starts while this standby is set).
        holdInStandby(sup, settings.startMode === "off" ? "off" : "awaiting-start");
        if (settings.startMode !== "off") armGapWatch(sup);
        console.error(
          settings.startMode === "off"
            ? "[Launcher] Tandem's Claude is turned off — not starting it"
            : settings.startMode === "on-click"
              ? "[Launcher] Tandem's Claude is set to start on click — waiting for Start"
              : "[Launcher] The v1.0 setup walkthrough is pending — Tandem's Claude waits for it",
        );
        await buildPlan(sup);
        return;
      }
      // Synchronous from the decrement above to the increment inside, so no
      // poll lands between them; the settings travel along rather than being
      // read a second time.
      try {
        await startInternal(sup, sup.stopEpoch, settings, "boot");
      } catch (err) {
        // A boot whose integrations read throws would otherwise leave the
        // status route reading a clean stop (#2145). Recorded only with no
        // child alive and no code already set, as in `recordStartThrow`;
        // rethrown so `index.ts` still logs it.
        if (sup.child === null && sup.lastError === undefined) setLastError(sup, "spawn-failed");
        throw err;
      }
    } finally {
      if (ownershipEnabled() && sup.presenceSuppressed && sup.shutdownCount === stopsAtEntry) {
        sup.presenceSuppressed = false;
        // One recompute, announcing the current value if it differs from
        // the last one announced (R2.3): at once, not through the settle.
        queueMicrotask(() => recomputePresence(sup, true));
      }
    }
  });
}
