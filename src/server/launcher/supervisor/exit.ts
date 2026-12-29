/**
 * The two handlers of a spawn's end: `onSpawnError` and `onSpawnExit`.
 *
 * Part of the launcher supervisor, which was one file until the tech-debt plan's step D4:
 * `../supervisor.ts` holds `createSupervisor` and the overview, and
 * `tests/server/launcher/supervisor-module-layers.test.ts` holds the layer order
 * (a file imports only files below it) and how the state objects may be used.
 */

import { isUncommandedResumeDeath, shouldClearSession } from "../cli-results.js";
import { DELIVERY_TRIP_REPORT } from "../supervisor-timing.js";
import { setCause } from "./events.js";
import { setBreakerTripped, setLastError, settleStartRefusal } from "./flags.js";
import { explained, failed, judgeAccountText } from "./output.js";
import { failBind, judgeable, markFactsDirty } from "./presence.js";
import { clearSavedSession } from "./saved.js";
import { probeCliUsableFailOpen } from "./settings-io.js";
import { type SpawnState } from "./spawn-state.js";
import { type SupervisorState } from "./state.js";
import { teardownTurnDelivery } from "./turns.js";

export function onSpawnError(
  sup: SupervisorState,
  sp: SpawnState,
  err: NodeJS.ErrnoException,
): void {
  // A child `error` is not a failed bind (#2358 PR 3b-1, Ruling O).
  setCause(sp.record, "child-error");
  teardownTurnDelivery(sup, sp);
  const wasCurrent = sup.child === sp.spawned;
  // CRITICAL: clear child state so status() doesn't lie about being
  // running and so subsequent start()/relaunch() actually re-attempt.
  // ENOENT is unrecoverable without user action — trip the breaker
  // immediately rather than schedule a doomed restart.
  // Guarded on identity: a late event from a superseded spawn must not
  // erase the handle of the process that replaced it.
  if (wasCurrent) {
    sup.child = null;
    markFactsDirty(sup);
    sup.currentCwd = undefined;
    sup.currentSessionId = undefined;
    sup.currentSpawnedAt = undefined;
    sup.currentResuming = false;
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
    if (sup.confirmTimer) {
      clearTimeout(sup.confirmTimer);
      sup.confirmTimer = null;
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
    setLastError(sup, "binary-not-found");
    setBreakerTripped(sup, true);
    console.error(
      `[Launcher] Reaper or Claude binary not found (${err.message}). Install Claude Code: npm i -g @anthropic-ai/claude-code`,
    );
  } else {
    setLastError(sup, "spawn-failed");
    console.error("[Launcher] Reaper spawn error:", err);
    if (!sup.stopRequested) sup.up.scheduleRestart();
  }
}

export function onSpawnExit(
  sup: SupervisorState,
  sp: SpawnState,
  code: number | null,
  signal: NodeJS.Signals | null,
): void {
  sp.exited = {
    code,
    epoch: sup.stopEpoch,
    stopping: sup.stopRequested,
    current: sup.child === sp.spawned,
  };
  teardownTurnDelivery(sup, sp);
  const ranFor = Date.now() - sp.spawnedAt;
  console.error(`[Launcher] Reaper exited (code=${code} signal=${signal} after ${ranFor}ms)`);
  // Identity-guarded for the same reason as the error handler above.
  const wasCurrent = sup.child === sp.spawned;
  // A superseded spawn's exit must not act on state the successor now
  // owns (#1995): neither the timer slot this spawn no longer holds, nor
  // the single `launcher-session.json` the successor is running on.
  if (wasCurrent) {
    sup.child = null;
    markFactsDirty(sup);
    // Cancel the confirmation timer — the process has already exited.
    if (sup.confirmTimer) {
      clearTimeout(sup.confirmTimer);
      sup.confirmTimer = null;
    }
  }
  // Read now, at the exit: a superseded spawn's leaked confirmation timer
  // must not flip it while the verdict waits for the streams.
  const confirmedAtExit = sp.resumeConfirmed;
  const commandedKill = sup.commandedKills.has(sp.spawned);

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
  const messageCouldDecide = sp.plan.resuming && !confirmedAtExit && !explained(sp) && failed(code);
  if (!messageCouldDecide || (sp.stdoutSettled && sp.stderrSettled)) {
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
    if (wasCurrent) sup.pendingExitVerdict = verdict;
    const settle = () => {
      try {
        judgeExit();
      } finally {
        if (sup.pendingExitVerdict === verdict) sup.pendingExitVerdict = null;
        release();
      }
    };
    const drainTimer = setTimeout(() => {
      if (sp.onStreamsSettled === null) return;
      sp.onStreamsSettled = null;
      console.error(
        `[Launcher] Claude's output did not end within ${sup.exitStreamDrainMs}ms of its exit — judging the exit on what arrived`,
      );
      settle();
    }, sup.exitStreamDrainMs);
    // Never what keeps the process alive: with nothing else running there
    // is no next plan to hold back.
    drainTimer.unref?.();
    sp.onStreamsSettled = () => {
      clearTimeout(drainTimer);
      settle();
    };
  }

  // Only the CURRENT spawn's exit may restart anything. A superseded one has
  // already been replaced: `stopInternal` does not wait for a handle that is
  // already `killed` (the stdin-gone, receipt and sign-in kills all leave
  // one), and `respawn` then lowers `stopRequested` and the breaker, so this
  // late exit would otherwise schedule a restart behind the relaunch.
  if (sup.stopRequested || !wasCurrent) return;
  // Asked, not retried (#2727): nothing below may rename that stop.
  if (sup.lastError === "account-changed") return;

  // A child we ended because it stopped accepting turns (#1868). The
  // windowed breaker in `scheduleRestart` cannot see this loop at a human
  // cadence — one wake every 30 s or slower never fills its window, and
  // `restartIndex` resets once a child has lived 30 s — so it has its own
  // count, with no time window.
  if (sp.killedForDelivery && ++sup.deliveryKillStreak >= sup.DELIVERY_KILL_LIMIT) {
    setBreakerTripped(sup, true);
    // Same guarded, fail-open probe as `scheduleRestart`'s trip: a missing
    // CLI (exit 127) can have its stdin error land before Node records the
    // exit, and that user needs Setup, not Restart.
    const cliUsable = probeCliUsableFailOpen(sup, "a wake-delivery failure");
    setLastError(sup, cliUsable ? "wake-delivery-failed" : "cli-unusable");
    console.error(
      cliUsable
        ? `[Launcher] Claude was ended ${sup.deliveryKillStreak} times in a row because it stopped accepting turns — giving up. Restart Claude Code to retry.`
        : "[Launcher] Claude kept failing to accept turns and the Claude CLI is missing or cannot be started — check the integration setup.",
    );
    if (cliUsable) {
      // Guarded for the same reason as the probe: this runs inside an
      // `exit` emit, where a throw is an uncaughtException.
      try {
        sup.reportDeliveryTrip(DELIVERY_TRIP_REPORT);
      } catch (err) {
        console.error("[Launcher] Wake-delivery report failed:", err);
      }
    }
    return;
  }

  sup.up.scheduleRestart();

  /** Everything that depends on the exit's verdict: the session clear, the
   * retry counter and judging site (a). Synchronous in the exit unless it
   * waits for the streams (above). */
  function judgeExit(): void {
    // Still the latest spawn: current at the exit, and no other spawn
    // started since. The same #1995 rule as `wasCurrent`; held across a
    // wait as defence in depth, since `buildPlan` already holds the next
    // spawn back until this runs.
    const stillLatest = wasCurrent && sup.latestSpawned === sp.spawned;
    judgeAccountText(sup, sp);
    if (stillLatest && !sp.startRefused) settleStartRefusal(sup, null);
    // The verdict, computed once: the clear below and judging site (a) must
    // agree, and the counter it reads is updated in between.
    const exitShape = {
      startRefused: sp.startRefused || sp.accountChanged,
      resuming: sp.plan.resuming,
      code,
      resumeConfirmed: confirmedAtExit,
      commandedKill,
      noConversationFound: sp.noConversationFound,
    };
    const priorUncommandedDeaths =
      sup.uncommandedDeaths?.sessionId === sp.plan.sessionId ? sup.uncommandedDeaths.count : 0;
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
            sp.noConversationFound ? "Claude has no such conversation" : `code=${code}`
          })`,
        );
        clearSavedSession(sup);
        sup.uncommandedDeaths = null;
      } else if (isUncommandedResumeDeath(exitShape)) {
        sup.uncommandedDeaths = { sessionId: sp.plan.sessionId, count: priorUncommandedDeaths + 1 };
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
    if (sp.record !== null && judgeable(sup, sp.record) && !clearSession) {
      try {
        failBind(sup, sp.record, "torn-down-unbound");
      } catch (err) {
        console.error("[Launcher] Bind judgement failed (ignored):", err);
      }
    }
  }
}
