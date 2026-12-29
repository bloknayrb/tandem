/**
 * Writing turns to a spawn's stdin (`sendTurn` is the only writer), the wakes owed when a write
 * cannot be made, the idle timer, and turn-delivery teardown.
 *
 * Part of the launcher supervisor, which was one file until the tech-debt plan's step D4:
 * `../supervisor.ts` holds `createSupervisor` and the overview, and
 * `tests/server/launcher/supervisor-module-layers.test.ts` holds the layer order
 * (a file imports only files below it) and how the state objects may be used.
 */

import { type TandemEvent } from "../../../shared/events/types.js";
import { isWakeWorthy } from "../../../shared/events/wake-scope.js";
import { SUPERVISOR_WAKE_PROMPT } from "../../../shared/launcher/contract.js";
import { serializeUserTurn } from "../../../shared/launcher/stream-json-turn.js";
import { RECEIPT_TIMEOUT } from "../supervisor-timing.js";
import { setCause } from "./events.js";
import { withLock } from "./flags.js";
import { armGapWatch, localHeld } from "./holds.js";
import { failBind, judgeable } from "./presence.js";
import { type SpawnState } from "./spawn-state.js";
import { type SupervisorState } from "./state.js";

export function markDeliveryKill(sup: SupervisorState, sp: SpawnState): void {
  sp.killedForDelivery = true;
  // A fault kill (#2358 PR 3b-1, R1.3): the stdin-gone and receipt kills.
  setCause(sp.record, "fault");
  // First kill only: the handler may run more than once for one child.
  if (sup.child === sp.spawned && sup.deliveryKillAt === undefined) sup.deliveryKillAt = Date.now();
}

function clearIdle(sp: SpawnState): void {
  sp.idleGen += 1;
  if (sp.idleTimer) {
    clearTimeout(sp.idleTimer);
    sp.idleTimer = null;
  }
}

export function armIdle(sup: SupervisorState, sp: SpawnState): void {
  clearIdle(sp);
  if (sp.idleMs === null || sp.turnInFlight || sp.unresolvedTurns > 0) return;
  const gen = sp.idleGen;
  sp.idleTimer = setTimeout(() => onIdle(sup, sp, gen), sp.idleMs);
}

function onIdle(sup: SupervisorState, sp: SpawnState, gen: number): void {
  sp.idleTimer = null;
  // Nothing awaits this, and `index.ts` exits the server on an unhandled
  // rejection, so the chain ends in a catch.
  withLock(sup, async () => {
    // Re-checked under the lock: a wake can land between the timer and the
    // lock, a Settings change can switch the lifetime to `always`, and a
    // delivery kill can already be ending this child (its restart must not
    // be swallowed by a stop flag).
    if (sup.child !== sp.spawned || sp.spawned.killed) return;
    if (gen !== sp.idleGen || sp.idleMs === null || sp.turnInFlight || sp.unresolvedTurns > 0)
      return;
    console.error(
      `[Launcher] Tandem's Claude was idle for ${Math.round(sp.idleMs / 1000)}s — stopping it until it is needed`,
    );
    await sup.up.stopByChoice("idle");
  }).catch((err: unknown) => {
    console.error("[Launcher] Idle stop failed:", err);
  });
}

export function clearLatch(sp: SpawnState): void {
  sp.turnInFlight = false;
  if (sp.latchTimer) {
    clearTimeout(sp.latchTimer);
    sp.latchTimer = null;
  }
  if (sp.receiptTimer) {
    clearTimeout(sp.receiptTimer);
    sp.receiptTimer = null;
  }
}

/** No envelope followed a write to an idle child within `turnReceiptMs`
 * (#1867). Nothing errored — a small write fits in the pipe buffer — so
 * without this the wake would wait out the 10-minute latch. End the child
 * through the stdin-gone handler, which carries its identity and liveness
 * guards and counts toward the `wake-delivery-failed` streak (#1868), and
 * re-arm the wake so teardown carries it to the successor (#1866). */
function onNoReceipt(sup: SupervisorState, sp: SpawnState): void {
  sp.receiptTimer = null;
  console.error(
    `[Launcher] No turn receipt within ${sup.turnReceiptMs}ms — Claude is alive but not reading its input; ending the session so the wake is retried`,
  );
  clearLatch(sp);
  sp.pendingWake = true;
  sp.onStdinGone(RECEIPT_TIMEOUT);
}

/**
 * The bind window (#2358 PR 3b-1, R1.2; Rulings D, E): started by the first
 * turn written to this spawn, inside the region its teardown cancels.
 * Flag off there is no record, so nothing is armed.
 */
function armBindWindow(sup: SupervisorState, sp: SpawnState): void {
  const rec = sp.record;
  if (rec === null || rec.windowStarted || sp.tornDown) return;
  rec.windowStarted = true;
  rec.windowTimer = setTimeout(() => {
    rec.windowTimer = null;
    try {
      if (rec.cause !== undefined || rec.tornDown || !judgeable(sup, rec)) return;
      failBind(sup, rec, rec.hasRunFiles ? "window-expired" : "no-run-files");
    } catch (err) {
      console.error("[Launcher] Bind window check failed (ignored):", err);
    }
  }, sup.bindWindowMs);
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
 * this spawn's own state (`sp`) and one supervisor-level boolean — never `child`, never a
 * stdin — so a stale callback cannot reach a successor. The bounded cost: a
 * callback that lands after a successor already consumed the flag sets it
 * again, which costs at most one extra payload-free wake, never a lost one. */
export function sendTurn(sup: SupervisorState, sp: SpawnState, text: string): boolean {
  const stdin = sp.spawned.stdin;
  if (!stdin?.writable) {
    console.error("[Launcher] Claude stdin not writable — turn not delivered");
    return false;
  }
  armBindWindow(sup, sp);
  // Receipt-check only a write to a child known to be idle. `turnInFlight`
  // blocks writes until a `result`, so a write can find a turn unresolved
  // only after the latch-expiry flush: the flush itself, or any write after
  // the FIRST of the two outstanding turns resolves. That child may
  // legitimately be deep in a silent tool call (#1867).
  const receiptCheckable = sp.unresolvedTurns === 0;
  sp.unresolvedTurns += 1;
  sp.turnInFlight = true;
  sp.lastTurnWrittenAt = Date.now();
  clearIdle(sp);
  if (sp.latchTimer) clearTimeout(sp.latchTimer);
  sp.latchTimer = setTimeout(() => {
    sp.latchTimer = null;
    // Not an error path we can distinguish from a legitimately long turn,
    // so log at a level that reads as diagnostic rather than failure.
    console.error("[Launcher] No result envelope within the wake window — assuming idle");
    sp.turnInFlight = false;
    flushPendingWake(sup, sp);
  }, sup.wakeLatchMs);
  stdin.write(serializeUserTurn(text), (err) => {
    if (!err) return;
    console.error("[Launcher] Failed to write turn:", err.message);
    // A failed write means the pipe is gone and the exit handler is about
    // to run. Drop the latch so it cannot outlive the write, and re-arm the
    // wake so the intent survives into the next spawn rather than dying
    // with this one. Do NOT retry against this stdin — it just refused.
    clearLatch(sp);
    if (sp.tornDown) {
      // Teardown already ran, so `pendingWake` is a dead flag nobody will
      // promote. Carry the wake across directly, unless a user stop ended
      // this spawn, or came after its teardown and already cleared what a
      // crash owed (#1866).
      oweWakeAfterTeardown(sup, sp);
    } else {
      sp.pendingWake = true;
    }
  });
  if (receiptCheckable) {
    if (sp.receiptTimer) clearTimeout(sp.receiptTimer);
    sp.receiptTimer = setTimeout(() => onNoReceipt(sup, sp), sup.turnReceiptMs);
  }
  return true;
}

function oweWakeAfterTeardown(sup: SupervisorState, sp: SpawnState): void {
  if (sp.carryOwedWake && sup.userStopCount === sp.stopCountAtTeardown)
    sup.wakeOwedAcrossSpawns = true;
}

/**
 * Claude Code never began this session, so nothing it was handed was read:
 * the wake is owed to the next spawn and the greeting is unspent. Unlike a
 * crash, a refusal cannot have been caused by the turn, so re-sending it is
 * safe. Before or after the exit's teardown.
 */
export function takeBackUnreadTurn(sup: SupervisorState, sp: SpawnState): void {
  const unread = sp.pendingWake || sp.unresolvedTurns > 0;
  clearLatch(sp);
  sp.unresolvedTurns = 0;
  if (sp.awaitingGreetingResult || sp.blamedGreeting) {
    if (sp.blamedGreeting) sup.greetingCrashedThisProcess = false;
    sp.awaitingGreetingResult = false;
    sp.blamedGreeting = false;
    sup.greeting = null;
  }
  if (!unread || localHeld(sup)) return;
  if (sp.tornDown) oweWakeAfterTeardown(sup, sp);
  else sp.pendingWake = true;
}

/** Send the deferred wake, if one is owed and the session is idle.
 *
 * `pendingWake` is cleared only on a successful write. Clearing it first
 * would mean a failed flush silently consumed the notification: the flag is
 * the only record that a wake is owed, and nothing downstream would ever
 * re-raise it. */
export function flushPendingWake(sup: SupervisorState, sp: SpawnState): void {
  if (!sp.pendingWake || sp.turnInFlight) return;
  // No wake turn while a local model answers chat (#1123 A2, R4.2), not
  // even one the supervisor raised itself; the switch back clears it.
  if (localHeld(sup)) return;
  if (sendTurn(sup, sp, SUPERVISOR_WAKE_PROMPT)) sp.pendingWake = false;
}

export function onTandemEvent(sup: SupervisorState, sp: SpawnState, event: TandemEvent): void {
  if (!isWakeWorthy(event)) return;
  // Coalesce rather than queue: the wake carries no payload, so N events
  // arriving mid-turn collapse to a single follow-up nudge. Claude reads
  // all of them at once via `tandem_checkInbox`.
  if (sp.turnInFlight) {
    sp.pendingWake = true;
    return;
  }
  // Keep the wake owed if the write could not be attempted, so the next
  // turn boundary — or the next spawn — retries it.
  if (!sendTurn(sup, sp, SUPERVISOR_WAKE_PROMPT)) sp.pendingWake = true;
}

/** `requestWake` on this spawn (#2358 PR 3b-2a, R1.1): `onTandemEvent`'s
 *  wake without its event filter. The licence (R1.2) and the local period
 *  (R1.3) are checked HERE, at the writer, so any caller inside the supervisor
 *  inherits them: a refusal, or a licence decision that throws, writes and
 *  owes nothing. */
export function requestWakeOnSpawn(sup: SupervisorState, sp: SpawnState): void {
  let refused: boolean;
  try {
    refused = sup.decideRefusal() !== null;
  } catch {
    refused = true;
  }
  if (refused || localHeld(sup)) return;
  if (sp.turnInFlight) {
    sp.pendingWake = true;
    return;
  }
  if (!sendTurn(sup, sp, SUPERVISOR_WAKE_PROMPT)) sp.pendingWake = true;
}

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
export function teardownTurnDelivery(sup: SupervisorState, sp: SpawnState): void {
  // This spawn's run state ends with it (#2358 PR 3a, R4.3, R4.4). Not
  // identity-guarded, like the rest of this function: `discard` belongs to
  // THIS spawn and ends nothing of a newer one.
  sp.run?.discard();
  // Latch once: `exit` and `error` can both reach here, and a user stop's
  // decision must not be re-read after `start()` lowers `userStopped`.
  if (!sp.tornDown) {
    sp.tornDown = true;
    if (sp.record) {
      sp.record.tornDown = true;
      if (sp.record.windowTimer) {
        clearTimeout(sp.record.windowTimer);
        sp.record.windowTimer = null;
      }
      if (sp.run) sup.recordBySerial.delete(sp.run.bind.serial);
    }
    sp.carryOwedWake = !sup.userStopped;
    sp.stopCountAtTeardown = sup.userStopCount;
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
    const unansweredOnOurKill = sup.stopRequested && sp.unresolvedTurns > 0;
    if ((sp.pendingWake || unansweredOnOurKill) && sp.carryOwedWake)
      sup.wakeOwedAcrossSpawns = true;
  }
  sp.unsubscribeFromEvents();
  sp.pendingWake = false;
  clearLatch(sp);
  clearIdle(sp);
  // A child that ends before its greeting turn does (a crash, a stop) has
  // not greeted anyone. A crash also ends greeting in this process: the
  // greeting turn may be what crashed it, and the restart must not send it
  // again (the same reasoning as the crash carry above). A stop we asked
  // for — the note's own Restart — may try again.
  if (sp.awaitingGreetingResult) {
    sp.awaitingGreetingResult = false;
    if (sup.greeting?.phase === "pending") sup.greeting.phase = "unanswered";
    if (!sup.stopRequested) {
      sup.greetingCrashedThisProcess = true;
      sp.blamedGreeting = true;
    }
  }
  // Identity-guarded: only drop the shared handle if it still points at
  // THIS spawn. A late exit from a superseded process must not clear the
  // successor's registration and leave it unreleasable by stopInternal.
  // The same guard decides the gap watch (#2181): a superseded spawn's
  // late teardown must not arm it while the successor is subscribed. It
  // sits outside the first-teardown latch on purpose — the identity, not
  // the latch, is what makes that safe.
  if (sup.activeTurnDelivery?.spawned === sp.spawned) {
    sup.activeTurnDelivery = null;
    if (sp.carryOwedWake) armGapWatch(sup);
  }
}
