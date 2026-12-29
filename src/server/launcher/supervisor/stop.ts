/**
 * Stopping and respawning: `relaunch`, `respawn`, `stopInternal` and the user's Stop and Start.
 *
 * Part of the launcher supervisor, which was one file until the tech-debt plan's step D4:
 * `../supervisor.ts` holds `createSupervisor` and the overview, and
 * `tests/server/launcher/supervisor-module-layers.test.ts` holds the layer order
 * (a file imports only files below it) and how the state objects may be used.
 */

import type { ChildProcess } from "node:child_process";
import { type LauncherSettings } from "../../../shared/launcher/contract.js";
import { ownershipEnabled } from "../../ownership-flag.js";
import { classifyRouteCwd } from "../safe-cwd.js";
import {
  type HeldAs,
  LicenseRefusedError,
  type RelocateOpts,
  type RespawnResult,
  type SpawnPlan,
  type SpawnRun,
} from "../supervisor-types.js";
import { setCause } from "./events.js";
import {
  cancelRestartTimer,
  recordLicenceRefusal,
  setBreakerTripped,
  setLastError,
  setLaunching,
  withLock,
} from "./flags.js";
import {
  armGapWatch,
  commandKill,
  disarmGapWatch,
  holdForLocalPeriod,
  isAlive,
  localHeld,
  releaseTurnDelivery,
  resetCrashAllowance,
} from "./holds.js";
import { buildPlan, prepareRun } from "./plan.js";
import { judgeActiveAtRelease, markFactsDirty } from "./presence.js";
import { armBackoffReset } from "./run.js";
import { clearSavedSession, persistRequestedCwd, readSavedSession } from "./saved.js";
import {
  idleMsFor,
  latestSettings,
  readSettingsNow,
  recordCliUnusable,
  writeSettings,
} from "./settings-io.js";
import { spawnOnce } from "./spawn.js";
import { type SupervisorState } from "./state.js";

// `newCwd` is optional for the same reason `startFresh`'s is: `buildPlan`
// already falls back through the integration's `workingDirectory` to home, and
// the chip CTAs fire from surfaces that legitimately have no document open.
// Requiring one here is what made the empty state's safe recovery unreachable
// while its session-destroying secondary kept working.
export async function relaunch(
  sup: SupervisorState,
  newCwd?: string,
  opts?: RelocateOpts,
): Promise<RespawnResult> {
  return withLock(sup, () => {
    resetCrashAllowance(sup);
    return respawn(sup, newCwd, opts, { clearSession: false });
  });
}

export async function carryOnAfterAccountSwitch(sup: SupervisorState): Promise<RespawnResult> {
  return withLock(sup, async () => {
    // Not `child !== null`: the stopped one may still be on its way out.
    if (sup.lastError !== "account-changed" || isAlive(sup)) {
      return { spawned: false, why: "no-account-question" };
    }
    if (sup.pendingExitVerdict !== null) await sup.pendingExitVerdict;
    const saved = readSavedSession(sup);
    if (saved === undefined) return { spawned: false, why: "conversation-unavailable" };
    // Its own folder, because a conversation resumes only there and the
    // configured one may have changed since. Screened like any other folder a
    // route names: the file it comes from can be edited by hand.
    let cwd: string | undefined;
    if (saved.cwd !== undefined) {
      const verdict = classifyRouteCwd(saved.cwd, { homeOverride: sup.opts.homeOverride });
      if (!verdict.ok) return { spawned: false, why: "conversation-unavailable" };
      cwd = verdict.cwd;
    }
    resetCrashAllowance(sup);
    return respawn(sup, cwd, undefined, { clearSession: false, carryOn: true });
  });
}

/** The stop+respawn sequence both public entry points perform. They differ by
 * exactly one statement — whether the saved session is dropped first — so the
 * flag is the API and everything else is shared.
 *
 * Callers wrap this in `withLock`; it must NOT lock itself (it awaits
 * `stopInternal`). Declared as a `function`, not a `const` arrow: when this was
 * one closure it was referenced above its own definition and by `startFresh`,
 * where a `const` would have been a TDZ error at the first user relaunch, not at
 * typecheck. Keep it a hoisted `function`.
 *
 * Statement order here is load-bearing and pinned by no single test:
 * `clearSavedSession` must precede `buildPlan` (or `startFresh` resumes the
 * session it was asked to drop), `stopRequested = false` must follow
 * `stopInternal`, and the persist must precede `spawnOnce`. */
export async function respawn(
  sup: SupervisorState,
  cwdOverride: string | undefined,
  opts: RelocateOpts | undefined,
  {
    clearSession,
    byMessage = false,
    heldAs = "message",
    carryOn = false,
  }: { clearSession: boolean; byMessage?: boolean; heldAs?: HeldAs; carryOn?: boolean },
): Promise<RespawnResult> {
  // Licence admission (#1521), at the very top — BEFORE `stopInternal`,
  // `clearSavedSession` and `persistRequestedCwd`, so a refused relaunch
  // never kills a running child, drops a session or moves the cwd. It
  // refuses by THROWING (the routes map it to 403). `lastError` is recorded
  // only with no child alive (a running child would carry a stale code into
  // its healthy run, see `SupervisorStatus`) and never over another code
  // (`recordLicenceRefusal`).
  const refusal = sup.decideRefusal();
  if (refusal) {
    if (sup.child === null) recordLicenceRefusal(sup, refusal);
    throw new LicenseRefusedError(refusal);
  }
  // Nothing to spawn (#2199): with a Claude alive, checked here, BEFORE the
  // stop, for the same reason as the licence — a Restart must not kill a
  // healthy Claude only to find it cannot start another. With none, after
  // the plan (`stopAndSpawn`), so a user with no integration still hears
  // "not set up" rather than "not found".
  if (sup.child !== null && sup.resolveCommand() === null) {
    recordCliUnusable(sup, "Restarting Claude");
    return { spawned: false, why: "cli-unusable" };
  }
  // Counted from BEFORE the stop (#2180): `kill()` marks the child killed at
  // once, so `status()` reads not-running for the whole SIGTERM wait, and
  // that is exactly the window that used to offer a Restart button.
  setLaunching(sup, sup.launching + 1);
  try {
    return await stopAndSpawn(sup, cwdOverride, opts, clearSession, byMessage, heldAs, carryOn);
  } finally {
    setLaunching(sup, sup.launching - 1);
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
  sup: SupervisorState,
  cwdOverride: string | undefined,
  opts: RelocateOpts | undefined,
  clearSession: boolean,
  byMessage: boolean,
  heldAs: HeldAs,
  carryOn: boolean,
): Promise<RespawnResult> {
  const steps = stopAndSpawnSteps(sup, cwdOverride, opts, clearSession, byMessage, heldAs, carryOn);
  if (!ownershipEnabled()) return steps;
  return steps.catch((err: unknown) => {
    if (sup.child === null && sup.lastError === undefined && sup.restartTimer === null) {
      setLastError(sup, "spawn-failed");
    }
    throw err;
  });
}

async function stopAndSpawnSteps(
  sup: SupervisorState,
  cwdOverride: string | undefined,
  opts: RelocateOpts | undefined,
  clearSession: boolean,
  byMessage: boolean,
  heldAs: HeldAs,
  carryOn: boolean,
): Promise<RespawnResult> {
  // What a held message start must leave as it found (review item 15).
  const userStoppedBefore = sup.userStopped;
  /** The Off below was saved as on-click: a hold after that leaves the stop
   *  flag lowered, since the mode is no longer Off (re-review, item 15). */
  let wroteOnClick = false;
  const gapWatchBefore = sup.gapUnsubscribe !== null;
  /** Hold this message start. Off stays Off: the stop flag and the gap watch
   *  go back to how it found them, so a held message start changes no state. */
  const heldAgain = (): RespawnResult => {
    holdForLocalPeriod(sup, heldAs);
    if (!wroteOnClick) {
      sup.userStopped = userStoppedBefore;
      if (!gapWatchBefore) disarmGapWatch(sup);
    }
    return { spawned: false, why: "held-by-local-model" };
  };
  // A message start is automatic (#1123 A2, R4.1): held while a local model
  // answers chat, and run at the user's switch back. Held HERE, before
  // `stopInternal()` and before the gap watch is armed (round-2 item 9), so
  // a held message start stops nothing, saves no mode (review N1) and arms
  // no watch across the awaits below. The user's own Start, Relaunch and
  // Start fresh, and a setup Apply, are honoured (R4.4).
  if (byMessage && localHeld(sup)) {
    holdForLocalPeriod(sup, heldAs);
    return { spawned: false, why: "held-by-local-model" };
  }
  // A shutdown that begins anywhere in this relaunch (the stop's exit wait,
  // the plan read, the run-file write) is caught after the write (#2358 PR
  // 3a, Ruling M). Counted from here rather than read raw: `stop()` leaves
  // `shuttingDown` raised, and a relaunch after an earlier `stop()` spawns,
  // as before.
  const shutdownsAtEntry = sup.shutdownCount;
  // #2358 PR 3b-1, R1.3: deliberate, set just before the stop.
  setCause(sup.activeTurnDelivery?.record, "deliberate");
  await stopInternal(sup);
  // Resolved before the session is dropped (#2199 review): a Start fresh
  // that finds no Claude Code must not have deleted the conversation on its
  // way to saying so. (Still answered after the plan, so a user with no
  // integration hears "not set up" — and that start fresh still drops it,
  // as before.)
  const claudeBin = sup.resolveCommand();
  if (clearSession && claudeBin !== null) clearSavedSession(sup);
  // relaunch/startFresh always mean "user is actively asking" → clear breaker.
  // A start for a message never runs beside a tripped breaker (the standby
  // watch and `startForMessage` both refuse it), so it has none to clear; it
  // leaves the attempt history alone too, so a message start cannot reset
  // the count of a Claude that is crashing now (#2196).
  if (!byMessage) {
    setBreakerTripped(sup, false);
    sup.recentAttempts = [];
    // The backoff restarts with the history (#2145): a user relaunch is a
    // fresh start, not one more rung of the crash loop. A message start
    // keeps the index and leaves it to `armBackoffReset` below.
    sup.restartIndex = 0;
    sup.deliveryKillStreak = 0;
  }
  // stopInternal() raised the stop flag on the way in. Lower it before the
  // new spawn, or the exit handler treats the *next* crash as a deliberate
  // stop and silently declines to restart — the supervisor stays dead.
  sup.stopRequested = false;
  sup.userStopped = false;
  // `stopInternal` above has nulled `child`; see `planAndSpawn` (#2181).
  armGapWatch(sup);
  let settings: LauncherSettings | undefined;
  let plan: SpawnPlan | null = null;
  try {
    settings = await readSettingsNow(sup);
    plan = await buildPlan(sup, cwdOverride);
  } finally {
    // No spawn is coming (no integration, nothing to run, or a read threw).
    // From `off` the watch armed above owes it nothing (#1866); the standby
    // watch still stands, so a later message can try again.
    if ((plan === null || claudeBin === null) && sup.standby === "off") disarmGapWatch(sup);
  }
  if (carryOn && plan) {
    // Asked to continue THIS conversation: never a fresh one in its place.
    if (!plan.resuming) {
      setBreakerTripped(sup, true);
      return { spawned: false, why: "conversation-unavailable" };
    }
    plan.allowAccountSwitch = true;
  }
  if (!plan || !settings) {
    if (clearSession && claudeBin === null) clearSavedSession(sup);
    return { spawned: false, why: "no-integration" };
  }
  if (claudeBin === null) {
    recordCliUnusable(sup, "Starting Claude");
    return { spawned: false, why: "cli-unusable" };
  }
  // Again after those awaits: the switch to the local model may have come
  // during them (review N2). Nothing is owed to undo then: that switch
  // cleared `wakeOwedAcrossSpawns`, and the gap watch armed above acts only
  // on events forwarded externally, which no event of the period is.
  if (byMessage && localHeld(sup)) return heldAgain();
  // A user start while the mode is `off` turns it back on as `on-click`
  // (#2195; Bryan's #2196 answer, applied to every user start). After the
  // plan, so a start that finds no integration changes nothing, and after
  // `respawn`'s licence check, so a refused one does not either. This covers
  // relaunch and start-fresh as well as Start: otherwise Claude would run
  // while Settings still said Off, and its first crash would stay down.
  if (settings.startMode === "off") {
    wroteOnClick = true;
    await persistStartMode(sup, "on-click");
    // Kept in step with the saved mode: if the spawn below fails, its error
    // outranks this anyway, and if it is retried the pill must not still say
    // "off" while Settings says "on click".
    if (sup.standby === "off") sup.up.setStandby("awaiting-start");
  }
  await persistRequestedCwd(sup, plan, cwdOverride, opts?.persistCwd);
  // And after that await (review N2), before the run files (#2358 PR 3a):
  // a held message start writes none and mints no owner handle.
  if (byMessage && localHeld(sup)) return heldAgain();
  // The run files (#2358 PR 3a), ownership on only. This path re-checks two
  // things after the write (Ruling M) — new behaviour here, which had no
  // re-check: every stop takes the lock, so only a shutdown (raised before
  // the lock) and the licence can move. Flag off, nothing here runs.
  let run: SpawnRun | null = null;
  if (ownershipEnabled()) {
    run = await prepareRun(sup, plan, claudeBin);
    const refusal = sup.decideRefusal();
    if (refusal) {
      run?.discard();
      // Recorded before the throw, as `respawn` does, so activation can bring
      // back the Claude this relaunch has already stopped.
      if (sup.child === null) recordLicenceRefusal(sup, refusal);
      throw new LicenseRefusedError(refusal);
    }
    if (sup.shuttingDown && sup.shutdownCount !== shutdownsAtEntry) {
      run?.discard();
      console.error("[Launcher] Not spawning: Tandem is shutting down");
      return { spawned: false, why: "shutting-down" };
    }
    // The local period may have begun during the write: held, and what the
    // write made is discarded first, so a held start leaves nothing behind.
    if (byMessage && localHeld(sup)) {
      run?.discard();
      return heldAgain();
    }
  }
  armBackoffReset(
    sup,
    await spawnOnce(sup, plan, idleMsFor(sup, latestSettings(sup, settings)), claudeBin, run, true),
  );
  return { spawned: true };
}

/** Wait up to `ms` for `c` to exit: true when it did. Whichever of the
 * listener and the timer loses is taken away again, so a stop leaves neither
 * a pending timer nor a listener on a child that would not go. Listener
 * first, then the timer, as the two waits in `stopInternal` always had it.
 * No `exitCode` fast path: a child that had already exited waits the bound
 * out, as before. Keep it a hoisted `function`. */
function waitForExit(c: ChildProcess, ms: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    c.once("exit", onExit);
    const timer = setTimeout(() => {
      c.off("exit", onExit);
      resolve(false);
    }, ms);
  });
}

export async function stopInternal(sup: SupervisorState): Promise<void> {
  sup.stopEpoch++;
  sup.stopRequested = true;
  sup.startRefusal = null;
  cancelRestartTimer(sup);
  if (sup.confirmTimer) {
    clearTimeout(sup.confirmTimer);
    sup.confirmTimer = null;
  }
  const c = sup.child;
  if (!c || c.killed) {
    // Already dead, or never started — nothing to signal. But we must still
    // DROP the handle rather than early-returning with `child` set:
    // spawnOnce() throws when `child` is non-null, so a killed-but-retained
    // handle turns the very next relaunch()/startFresh() into a user-visible
    // "relaunch failed" for a supervisor that is, in fact, idle.
    judgeActiveAtRelease(sup);
    releaseTurnDelivery(sup);
    sup.child = null;
    markFactsDirty(sup);
    sup.currentCwd = undefined;
    sup.currentSessionId = undefined;
    sup.currentSpawnedAt = undefined;
    sup.currentResuming = false;
    return;
  }
  try {
    commandKill(sup, c, "SIGTERM");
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
  const exited = await waitForExit(c, SIGTERM_GRACE_MS);
  if (!exited) {
    console.error("[Launcher] Reaper did not exit on SIGTERM — escalating to SIGKILL");
    try {
      commandKill(sup, c, "SIGKILL");
    } catch {
      // best-effort
    }
    await waitForExit(c, SAFETY_NET_MS - SIGTERM_GRACE_MS);
    if (c.exitCode === null && c.signalCode === null) {
      console.error(
        "[Launcher] Reaper failed to exit even after SIGKILL — abandoning handle, child may persist",
      );
      setLastError(sup, "stop-failed");
      c.once("exit", () => sup.lastError === "stop-failed" && setLastError(sup, undefined));
    }
  }
  // Unconditional, and NOT left to the `exit` handler: the abandon branch
  // above reaches here with a process that is still alive and will never emit
  // `exit`, so this is the only release that runs on that path.
  judgeActiveAtRelease(sup);
  releaseTurnDelivery(sup);
  sup.child = null;
  markFactsDirty(sup);
  sup.currentCwd = undefined;
  sup.currentSessionId = undefined;
  sup.currentSpawnedAt = undefined;
  sup.currentResuming = false;
}

/** Best-effort write of the start mode from inside a lock-held operation.
 * Logged, never thrown: the start the user asked for still happens, and the
 * cost of a failed write is that the next launch reads the old mode. */
async function persistStartMode(
  sup: SupervisorState,
  mode: LauncherSettings["startMode"],
): Promise<void> {
  try {
    // Over an unreadable file, the fields this does not touch come from the
    // last good read, as in `updateSettings`: a Start from Off must not also
    // save the default lifetime over the user's "stop when idle".
    await writeSettings(sup, { startMode: mode });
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
export async function stopByChoice(sup: SupervisorState, kind: "off" | "idle"): Promise<void> {
  setLastError(sup, undefined);
  if (kind === "off") {
    sup.userStopped = true;
    sup.userStopCount += 1;
    sup.wakeOwedAcrossSpawns = false;
    // Turned off: nothing the local period held is owed a start (R5.1).
    sup.heldStarts.clear();
    // #2358 PR 3b-1 (R1.3, R1.4 site b): the cause first, then the judgement.
    setCause(sup.activeTurnDelivery?.record, "deliberate");
    judgeActiveAtRelease(sup);
    releaseTurnDelivery(sup);
    disarmGapWatch(sup);
  } else {
    setCause(sup.activeTurnDelivery?.record, "deliberate");
    judgeActiveAtRelease(sup);
    releaseTurnDelivery(sup);
    armGapWatch(sup);
  }
  sup.up.setStandby(kind);
  await stopInternal(sup);
}

export async function startByUser(sup: SupervisorState): Promise<RespawnResult> {
  return withLock(sup, async () => {
    // Alive means a child that has not been killed or exited. A handle the
    // sign-in trip or a delivery kill already ended is not, and Start must
    // replace it rather than answer "running" and do nothing.
    if (isAlive(sup)) return { spawned: true };
    resetCrashAllowance(sup);
    return respawn(sup, undefined, undefined, { clearSession: false });
  });
}
