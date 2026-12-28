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
 *
 * Layout (tech-debt plan D4 step 1). This file is `createSupervisor`: it makes
 * the state object, wires three subscriptions and returns the public object,
 * each member forwarding to a function under `supervisor/`. Those functions
 * were this closure's inner functions; each now takes the state as `sup`
 * (`supervisor/state.ts`), and a spawn's functions also take that spawn's own
 * state as `sp` (`supervisor/spawn-state.ts`). The files are layered, lowest
 * first: events, spawn-state, state, holds, saved, presence, flags,
 * greeting-state, settings-io, turns, plan, output, exit, spawn, run, stop,
 * standby, api. `tests/server/launcher/supervisor-module-layers.test.ts` holds
 * that order and the rules for the two state objects.
 */

import { ownershipEnabled } from "../ownership-flag.js";
import { subscribeAcpPeriod } from "./acp-hold.js";
import {
  licenceRefusal,
  refreshConfigured,
  resumeAfterLicence,
  startAfterSetup,
  startFresh,
  status,
  stop,
  updateSettings,
  wokenAt,
} from "./supervisor/api.js";
import { withLock } from "./supervisor/flags.js";
import {
  classifyGreetingReply,
  isOwnChildReply,
  isOwnChildSession,
  ownSpawn,
  spendGreeting,
} from "./supervisor/greeting-state.js";
import { skipsSafetyCheck } from "./supervisor/holds.js";
import { launcherFacts } from "./supervisor/presence.js";
import { scheduleRestart, start } from "./supervisor/run.js";
import {
  onAcpHoldChange,
  onLocalPeriodChange,
  requestWake,
  setStandby,
  startOrWake,
} from "./supervisor/standby.js";
import { SupervisorState } from "./supervisor/state.js";
import {
  carryOnAfterAccountSwitch,
  relaunch,
  startByUser,
  stopByChoice,
} from "./supervisor/stop.js";
import { type SupervisorOpts, type TandemPresenceSeam } from "./supervisor-options.js";
import { type Supervisor } from "./supervisor-types.js";

export function createSupervisor(opts: SupervisorOpts): Supervisor {
  const sup: SupervisorState = new SupervisorState(opts, {
    scheduleRestart: (...a) => scheduleRestart(sup, ...a),
    stopByChoice: (...a) => stopByChoice(sup, ...a),
    setStandby: (...a) => setStandby(sup, ...a),
  });
  const unsubscribeTandemReply = (sup.opts.subscribeTandemReply ?? (() => () => {}))(
    (sessionId, bound) => {
      if (sup.greeting === null || sup.greeting.phase === "answered") return;
      if (!isOwnChildReply(sup, sessionId, bound)) return;
      sup.greeting.phase = "answered";
      unsubscribeTandemReply();
      spendGreeting(sup);
    },
  );

  // Registered for the supervisor's lifetime, like the reply subscription above.
  sup.opts.registerGreetingReplyClassifier?.((...a) => classifyGreetingReply(sup, ...a));

  sup.opts.localPeriod?.subscribe((...a) => onLocalPeriodChange(sup, ...a));

  // ADR-060: keep Claude down while another agent is chosen, without the shutdown latches.
  subscribeAcpPeriod(sup.opts, async (held) => {
    if (sup.shuttingDown) return;
    await withLock(sup, () => onAcpHoldChange(sup, held)).catch((err: unknown) => {
      console.error("[Launcher] Handling managed-agent switch failed:", err);
    });
  });

  /** R2.7 (#2358 PR 3b-1). Flag off every read is false and nothing fires. */
  const presenceSeam: TandemPresenceSeam = {
    isPresent: () => ownershipEnabled() && sup.announcedPresent,
    subscribe: (cb) => {
      sup.presenceListeners.add(cb);
      return () => sup.presenceListeners.delete(cb);
    },
    onRunStart: (cb) => {
      sup.runStartListeners.add(cb);
      return () => sup.runStartListeners.delete(cb);
    },
    onSpawnStarted: (cb) => {
      sup.spawnStartedListeners.add(cb);
      return () => sup.spawnStartedListeners.delete(cb);
    },
    onFailedBind: (cb) => {
      sup.failedBindListeners.add(cb);
      return () => sup.failedBindListeners.delete(cb);
    },
    standbyNotOff: () => ownershipEnabled() && sup.standby !== "off",
    launcherFacts: () => launcherFacts(sup),
    onFactsChanged: (cb) => {
      sup.factsListeners.add(cb);
      return () => sup.factsListeners.delete(cb);
    },
    diagnosticsForTests: () => ({
      recomputes: sup.presenceRecomputes,
      settlePending: sup.settleTimer !== null,
      lastRunBound: sup.lastRunBound,
      startPasses: sup.startPasses,
    }),
  };

  return {
    start: (...a) => start(sup, ...a),
    relaunch: (...a) => relaunch(sup, ...a),
    carryOnAfterAccountSwitch: (...a) => carryOnAfterAccountSwitch(sup, ...a),
    stop: (...a) => stop(sup, ...a),
    startFresh: (...a) => startFresh(sup, ...a),
    status: (...a) => status(sup, ...a),
    refreshConfigured: (...a) => refreshConfigured(sup, ...a),
    startAfterSetup: (...a) => startAfterSetup(sup, ...a),
    resumeAfterLicence: (...a) => resumeAfterLicence(sup, ...a),
    licenceRefusal: (...a) => licenceRefusal(sup, ...a),
    startByUser: (...a) => startByUser(sup, ...a),
    updateSettings: (...a) => updateSettings(sup, ...a),
    safetyCheckForcedOn: () => sup.safetyCheckForcedOn,
    appliedSettings: () =>
      sup.lastGoodSettings
        ? { ...sup.lastGoodSettings, skipSafetyCheck: skipsSafetyCheck(sup) }
        : null,
    tandemPresence: () => presenceSeam,
    requestWake: (...a) => requestWake(sup, ...a),
    startOrWake: (...a) => startOrWake(sup, ...a),
    ownSpawn: (...a) => ownSpawn(sup, ...a),
    isOwnChildSession: (...a) => isOwnChildSession(sup, ...a),
    wokenAt: (...a) => wokenAt(sup, ...a),
  };
}
