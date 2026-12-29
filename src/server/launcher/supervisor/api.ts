/**
 * The rest of the public surface: settings updates, `stop`, `startFresh`, `status`, and the
 * starts after setup and after a licence is activated.
 *
 * Part of the launcher supervisor, which was one file until the tech-debt plan's step D4:
 * `../supervisor.ts` holds `createSupervisor` and the overview, and
 * `tests/server/launcher/supervisor-module-layers.test.ts` holds the layer order
 * (a file imports only files below it) and how the state objects may be used.
 */

import {
  type LauncherSettings,
  type LauncherSettingsPatch,
  type TandemClaudeAfterSetup,
} from "../../../shared/launcher/contract.js";
import { type AiRefusal } from "../../license/ai-refusal.js";
import { ownershipEnabled } from "../../ownership-flag.js";
import { DELIVERY_KILL_EXIT_GRACE_MS, RUN_FILE_DELETE_WAIT_MS } from "../supervisor-timing.js";
import {
  type RelocateOpts,
  type RespawnResult,
  type SupervisorStatus,
} from "../supervisor-types.js";
import { setCause } from "./events.js";
import {
  recordLicenceRefusal,
  recordStartThrow,
  setLastError,
  shownStartRefusal,
  withLock,
} from "./flags.js";
import { greetingLate } from "./greeting-state.js";
import {
  anotherAiOn,
  armGapWatch,
  disarmGapWatch,
  isAlive,
  localHeld,
  otherAiHolds,
  skipsSafetyCheck,
} from "./holds.js";
import { buildPlan } from "./plan.js";
import { bindFailed, cancelSettle, markFactsDirty } from "./presence.js";
import { onRestartFailed, startInternal } from "./run.js";
import { idleMsFor, readSettingsNow, recordCliUnusable, writeSettings } from "./settings-io.js";
import { setStandby } from "./standby.js";
import { type SupervisorState } from "./state.js";
import { respawn, stopByChoice, stopInternal } from "./stop.js";

export async function updateSettings(
  sup: SupervisorState,
  patch: LauncherSettingsPatch,
): Promise<LauncherSettings> {
  return withLock(sup, async () => {
    let next: LauncherSettings;
    try {
      // An unreadable file merges onto what this supervisor last knew, not
      // onto the fallback: a lifetime change made while antivirus holds the
      // file must not also save `on-click` over the user's real start mode.
      next = await writeSettings(sup, patch);
    } catch (err) {
      // Turning Claude off is never refused. If the mode cannot be saved —
      // a file from a newer Tandem, a failed write — Claude still stops now;
      // the caller still gets the error, because the next launch will not
      // know it was turned off.
      if (patch.startMode === "off" && sup.standby !== "off") await stopByChoice(sup, "off");
      // Nor is turning the safety check back on.
      if (patch.skipSafetyCheck === false) {
        sup.safetyCheckForcedOn = true;
        await applySafetyCheckChange(sup);
      }
      throw err;
    }
    if (next.startMode === "off") {
      if (sup.standby !== "off") await stopByChoice(sup, "off");
    } else if (sup.standby === "off") {
      // Switching the mode back on does not start Claude by itself: the mode
      // is about launch, and a radio click that spawned a process would be
      // work nobody asked for. Start is one click away.
      setStandby(sup, "awaiting-start");
      armGapWatch(sup);
    }
    // Only a lifetime change restarts the clock; a start-mode change leaves it.
    if ((patch.lifetime !== undefined || patch.idleMinutes !== undefined) && isAlive(sup)) {
      sup.activeTurnDelivery?.setIdlePolicy(idleMsFor(sup, next));
    }
    await applySafetyCheckChange(sup);
    return next;
  });
}

/**
 * Restart a running Claude whose safety-check grant differs from the setting
 * (#2387), in its folder, so the conversation goes on. Compared with what the
 * CHILD was started with, not with the old setting. Never throws: the setting
 * is saved either way, and a failed restart shows in the status. Caller holds
 * the op lock.
 */
async function applySafetyCheckChange(sup: SupervisorState): Promise<void> {
  if (!isAlive(sup) || sup.spawnedSkippingCheck === skipsSafetyCheck(sup)) return;
  const cwd = sup.currentCwd;
  try {
    // Taking the grant away comes first: `respawn` refuses before its stop
    // when it could not start another (licence, missing CLI).
    if (sup.spawnedSkippingCheck) {
      setCause(sup.activeTurnDelivery?.record, "deliberate");
      await stopInternal(sup);
    }
    await respawn(sup, cwd, undefined, { clearSession: false });
  } catch (err) {
    recordStartThrow(sup, err, "Could not restart Claude after the safety-check setting changed");
  }
}

/** The user turning Claude off. Carries no owed wake to a later spawn
 * (#1866): the clear lives HERE, not in `stopInternal`, because `respawn`
 * runs `stopInternal` too, and a Restart after a crash must keep the wake the
 * crash owed. */
export async function stop(sup: SupervisorState): Promise<void> {
  // Synchronously, before the lock: a message start already queued AHEAD of
  // this stop must not spawn a Claude that shutdown then SIGTERMs (#2196).
  sup.shuttingDown = true;
  sup.shutdownCount += 1;
  // #2358 PR 3b-1, R2.3: nothing about presence is emitted from here until a
  // `start()` that began after this stop ends.
  if (ownershipEnabled()) {
    sup.presenceSuppressed = true;
    cancelSettle(sup);
  }
  return withLock(sup, async () => {
    sup.userStopped = true;
    sup.userStopCount += 1;
    sup.wakeOwedAcrossSpawns = false;
    sup.heldStarts.clear();
    // A crash may have armed the watch; a user stop carries nothing (#2181).
    disarmGapWatch(sup);
    // Shutdown: no message may start Claude after this (#2196); see
    // `shuttingDown`.
    setStandby(sup, undefined);
    setCause(sup.activeTurnDelivery?.record, "deliberate");
    await stopInternal(sup);
    // The stopped spawn's run files (#2358 PR 3a): flag off there are none,
    // so the wait below is skipped; flag on their deletions are awaited.
    // Bounded (review round 2, item 3): shutdown awaits this before the
    // store lock is released, and the desktop shell allows 5 s; a stuck
    // delete is left to the boot sweep.
    if (sup.pendingRunFileDeletes.size > 0) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.allSettled([...sup.pendingRunFileDeletes]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, RUN_FILE_DELETE_WAIT_MS);
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
    }
  });
}

export async function startFresh(
  sup: SupervisorState,
  cwdOverride?: string,
  opts?: RelocateOpts,
): Promise<RespawnResult> {
  return withLock(sup, () => respawn(sup, cwdOverride, opts, { clearSession: true }));
}

/** See `Supervisor.wokenAt` (#2358 PR 3b-2e2). Flag off: null, read first. */
export function wokenAt(sup: SupervisorState): number | null {
  try {
    if (!ownershipEnabled()) return null;
    const delivery = sup.activeTurnDelivery;
    if (delivery === null || sup.child !== delivery.spawned || delivery.spawned.killed) return null;
    return delivery.wokenAt();
  } catch {
    return null;
  }
}

export function status(sup: SupervisorState): SupervisorStatus {
  if (
    sup.child &&
    !sup.child.killed &&
    sup.child.pid !== undefined &&
    sup.currentCwd !== undefined &&
    sup.currentSessionId !== undefined &&
    sup.currentSpawnedAt !== undefined
  ) {
    return {
      running: true,
      reaperPid: sup.child.pid,
      cwd: sup.currentCwd,
      sessionId: sup.currentSessionId,
      resuming: sup.currentResuming,
      // No `spawned === child` identity check: `child` and
      // `activeTurnDelivery` are assigned in one synchronous stretch of
      // `spawnOnce`, and every exit path tears delivery down before nulling
      // `child`, so there is no observable window where they disagree.
      busy: sup.activeTurnDelivery !== null && sup.activeTurnDelivery.isBusy(),
      spawnedAt: sup.currentSpawnedAt,
      ...(greetingLate(sup) ? { greetingLate: true as const } : {}),
      // Running, and not woken while a local model answers chat (R4.5).
      ...(localHeld(sup) ? { heldForLocalModel: true as const } : {}),
      ...(sup.lastSpawnIgnoredWorkingDirectory
        ? { workingDirectoryIgnored: sup.lastSpawnIgnoredWorkingDirectory }
        : {}),
      ...(bindFailed(sup) ? { bindFailed: true as const } : {}),
      ...(sup.accessDenied ? { accessDenied: true as const } : {}),
      actionsUnchecked: sup.actionsUnchecked,
    };
  }
  // A `cli-unusable` with no crash behind it (#2199) is a reading of the
  // filesystem, so it lapses once Claude Code is there: otherwise it would
  // mask the standby's Start, and the only remedy it names (Set up) would
  // keep offering an install the user has already done. One resolve per
  // poll, only while this is the error; a tripped breaker's copy waits for
  // the user's Restart as before.
  if (
    sup.lastError === "cli-unusable" &&
    !sup.breakerTripped &&
    sup.child === null &&
    sup.resolveCommand() !== null
  ) {
    sup.lastError = undefined;
    // The published state reads it (#2358 PR 5a-3: `tandemStartable` and
    // `notPresentReason`); presence stays Ruling H's, untouched here.
    markFactsDirty(sup);
  }
  const stopped: Extract<SupervisorStatus, { running: false }> = { running: false };
  if (sup.lastError) stopped.lastError = sup.lastError;
  if (restartPending(sup)) stopped.restartPending = true;
  stopped.startRefusal = shownStartRefusal(sup, stopped.restartPending === true);
  if (sup.configured === false) stopped.configured = false;
  // Beside `restartPending` too: a pending restart with a standby is a START
  // from standby (`respawn` runs while `standby` is still set, until the
  // spawn clears it), which the client shows as "Starting Claude…".
  if (greetingLate(sup)) stopped.greetingLate = true;
  // A `lastError` outranks it, as it outranks `standby`: a crash loop's
  // breaker, a sign-in or licence refusal is the more specific diagnosis.
  if (bindFailed(sup) && sup.lastError === undefined) stopped.bindFailed = true;
  if (sup.lastSpawnIgnoredWorkingDirectory) {
    stopped.workingDirectoryIgnored = sup.lastSpawnIgnoredWorkingDirectory;
  }
  if (sup.standby !== undefined && sup.lastError === undefined) {
    stopped.standby = sup.standby;
    // The conditions the standby watch applies, so the chat panel can promise
    // "resuming" only when a message really will start Claude (#2196). The
    // licence half is the push's own refusal there (a refused event is never
    // forwarded, so it never reaches the watch) and `decideRefusal` here. The
    // in-memory check goes first: once the licence gate ships, `decideRefusal`
    // reads the licence file, and this runs on every status poll.
    const wouldStartOnMessage =
      !sup.shuttingDown && !sup.breakerTripped && !anotherAiOn(sup) && sup.decideRefusal() === null;
    // While a local model answers chat a message starts nothing (#1123 A2,
    // R4.5): the chat panel must not promise "Claude is resuming" under a
    // chat the local model answers.
    if (wouldStartOnMessage && !localHeld(sup)) stopped.startsOnMessage = true;
    if (localHeld(sup) && sup.standby !== "off" && wouldStartOnMessage) {
      stopped.heldForLocalModel = true;
    }
  }
  // A held automatic start is held by the local period alone (R4.5).
  // Never for a Claude the user stopped or turned off (R4.5).
  // A `lastError` is a diagnosis and outranks it, as it outranks `standby`.
  if (
    localHeld(sup) &&
    sup.heldStarts.size > 0 &&
    !sup.userStopped &&
    sup.standby !== "off" &&
    sup.lastError === undefined
  ) {
    stopped.heldForLocalModel = true;
  }
  return stopped;
}

/** Tandem is already bringing Claude back, so a Restart button would race it
 * (#2180). Never true beside a tripped breaker: that is "stopped for good",
 * and the failure state must show. */
function restartPending(sup: SupervisorState): boolean {
  if (sup.breakerTripped) return false;
  if (sup.restartTimer !== null || sup.launching > 0 || sup.messageStartQueued) return true;
  // A delivery kill (#1867/#1868) marks the child killed before its exit
  // schedules the restart; bounded, see `DELIVERY_KILL_EXIT_GRACE_MS`.
  return (
    sup.child !== null &&
    sup.child.killed &&
    !sup.stopRequested &&
    sup.deliveryKillAt !== undefined &&
    Date.now() - sup.deliveryKillAt < DELIVERY_KILL_EXIT_GRACE_MS
  );
}

export function startAfterSetup(sup: SupervisorState): Promise<TandemClaudeAfterSetup> {
  let decide!: (d: TandemClaudeAfterSetup) => void;
  const decision = new Promise<TandemClaudeAfterSetup>((resolve) => {
    decide = resolve;
  });
  withLock(sup, async () => {
    // This is the walkthrough's confirm, if one was owed: the hold is
    // released (or kept, below) exactly once — but only once there is a
    // Claude Code setup to start. Without one (a Desktop-only "Continue
    // without connecting", a throw before the decision) the hold stays, so
    // an Apply that adds Claude Code later this launch still starts it.
    const heldForWalkthrough = sup.walkthroughHold;
    const plan = await buildPlan(sup);
    if (!plan) return decide("not-configured");
    sup.walkthroughHold = false;
    if (sup.shuttingDown) return decide("held");
    if (isAlive(sup) || restartPending(sup)) return decide("running");
    const settings = await readSettingsNow(sup);
    // The walkthrough's own hold (#2198) is released when the user confirms
    // with the mode automatic — including a mode they just chose in the
    // walkthrough, which is the point of showing it there, and an Off they
    // then reversed. Any other standby, or another mode, holds.
    const releasesWalkthrough =
      heldForWalkthrough && sup.standby === "awaiting-start" && settings.startMode === "auto";
    // Otherwise the user's own Off (an Apply is not a Start), a mode that is
    // not automatic (on-click holds boot, #2195, and a first Apply is boot
    // for a Claude that has never run), or any standby (idle is a choice too).
    if (
      !releasesWalkthrough &&
      (sup.userStopped ||
        settings.startMode !== "auto" ||
        // A standby a local-period hold set is not a choice (#1123 A2): an
        // Apply is honoured like Start (R4.1).
        (sup.standby !== undefined && !sup.standbyByLocalPeriod))
    ) {
      return decide("held");
    }
    // A tripped breaker (a crash loop, a sign-in stop) or a stop that could
    // not be confirmed (its child may still be alive) is a diagnosis for the
    // user to act on: an Apply does not clear it the way their Start does.
    if (sup.breakerTripped || sup.lastError === "stop-failed") return decide("held");
    // Bryan's #2196 rule here too: never a second AI beside the user's own.
    // Before the licence check, which RECORDS its refusal: activating the
    // licence resumes that, starting Tandem's Claude beside the user's AI.
    if (otherAiHolds(sup)) return decide("other-ai");
    const refusal = sup.decideRefusal();
    if (refusal !== null) {
      recordLicenceRefusal(sup, refusal);
      return decide("refused");
    }
    // Checked before "starting" is promised (#2199): a done screen that says
    // starting and then shows nothing is the false claim this answer exists
    // to avoid.
    if (sup.resolveCommand() === null) {
      recordCliUnusable(sup, "Setup found a Claude Code entry");
      // Nothing started, so nothing was released: the next Apply — after
      // the user installs Claude Code — releases the walkthrough's hold as
      // this one would have.
      sup.walkthroughHold = heldForWalkthrough;
      return decide("cli-unusable");
    }
    decide("starting");
    console.error("[Launcher] Setup found a Claude Code entry — starting Tandem's Claude");
    // `respawn` reads the plan and settings again under this same lock: a
    // second read, kept so this start takes respawn's one path rather than
    // a variant fed from the checks above.
    try {
      await respawn(sup, undefined, undefined, { clearSession: false });
    } catch (err) {
      recordStartThrow(sup, err, "Starting Claude after setup failed");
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

export async function refreshConfigured(sup: SupervisorState): Promise<void> {
  // Under the lock so it cannot interleave with a respawn's own plan.
  // `buildPlan` writes `configured`; the plan itself is discarded.
  return withLock(sup, async () => {
    await buildPlan(sup);
  });
}

/** See `Supervisor.resumeAfterLicence`. Under the op lock, and idempotent. */
export async function resumeAfterLicence(sup: SupervisorState): Promise<void> {
  // Unlocked pre-check: activation must never queue behind an in-flight
  // launcher op (a relaunch can hold the lock for seconds) when there is
  // nothing to resume. Re-checked under the lock below.
  if (sup.lastRefusal === null) return;
  return withLock(sup, async () => {
    // A breaker trip is never "resumable on activation", whatever refused
    // after it.
    // An Off after the refusal is covered twice over (#2195): turning Claude
    // off raises `userStopped` here, and `planAndSpawn`'s settings hold
    // refuses any non-user start while the saved mode is off.
    if (sup.child !== null || sup.lastRefusal === null || sup.userStopped || sup.breakerTripped)
      return;
    console.error("[Launcher] Licence activated — starting Claude Code");
    // Cleared first: a start the gate refuses again re-records it, and a
    // spawn would clear it anyway.
    sup.lastRefusal = null;
    if (sup.lastError === "unlicensed") setLastError(sup, undefined);
    const epoch = sup.stopEpoch;
    try {
      await startInternal(sup, epoch, undefined, "licence");
    } catch (err) {
      // `buildPlan` threw (`integrations.json` unreadable or invalid). Same
      // handling as a crash restart's, so the real cause reaches the chip
      // instead of a stale "unlicensed".
      onRestartFailed(sup, err, epoch);
    }
  });
}

export function licenceRefusal(sup: SupervisorState): AiRefusal | null {
  return sup.lastRefusal;
}
