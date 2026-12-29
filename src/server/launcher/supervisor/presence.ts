/**
 * Tandem's Claude's presence and launcher facts for ownership (#2358 PR 3b-1): when they are
 * recomputed, and judging a spawn's bind.
 *
 * Part of the launcher supervisor, which was one file until the tech-debt plan's step D4:
 * `../supervisor.ts` holds `createSupervisor` and the overview, and
 * `tests/server/launcher/supervisor-module-layers.test.ts` holds the layer order
 * (a file imports only files below it) and how the state objects may be used.
 */

import { type LauncherFacts } from "../../ownership/decision-types.js";
import { ownershipEnabled } from "../../ownership-flag.js";
import { type FailedBindReason } from "../supervisor-options.js";
import { START_CANNOT_HELP } from "../supervisor-timing.js";
import { type SpawnRecord } from "../supervisor-types.js";
import { notifyEach } from "./events.js";
import { acpHeld } from "./holds.js";
import { type SupervisorState } from "./state.js";

function setLastRunBound(sup: SupervisorState, next: boolean): void {
  sup.lastRunBound = next;
  markPresenceDirty(sup);
}

/** A field presence reads was written: recompute once per synchronous run
 *  (R2.3). Flag off: nothing. */
export function markPresenceDirty(sup: SupervisorState): void {
  if (!ownershipEnabled() || sup.presenceRecomputeQueued) return;
  sup.presenceRecomputeQueued = true;
  queueMicrotask(() => {
    sup.presenceRecomputeQueued = false;
    recomputePresence(sup, false);
    // After the recompute, so a listener reads presence as announced.
    markFactsDirty(sup);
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
export function markFactsDirty(sup: SupervisorState): void {
  if (!ownershipEnabled() || sup.factsNotifyQueued || sup.factsListeners.size === 0) return;
  sup.factsNotifyQueued = true;
  queueMicrotask(() => {
    sup.factsNotifyQueued = false;
    notifyEach(sup.factsListeners, "facts");
  });
}

/**
 * The launcher's facts for ownership's published state (#2358 PR 5a-3;
 * ownership design §10.2, ADR-054's 5a-3 amendment). Null while ownership
 * is off. A reader: it writes nothing (the licence read is `decideRefusal`,
 * as `status()` reads it).
 */
export function launcherFacts(sup: SupervisorState): LauncherFacts | null {
  if (!ownershipEnabled()) return null;
  const failedBind = bindFailed(sup);
  // Start cannot help these (ownership design §10.2, "Where Start can
  // help"): a sign-in, licence or missing-CLI refusal, an open account
  // question, a start Claude Code keeps refusing. A tripped breaker
  // and Off still count: Start resets the one and leaves the other.
  const blocked = sup.lastError !== undefined && START_CANNOT_HELP.has(sup.lastError);
  return {
    running: sup.child !== null && !sup.child.killed,
    startPending:
      sup.messageStartQueued ||
      sup.passesQueued > 0 ||
      sup.launching > 0 ||
      sup.restartTimer !== null,
    off: sup.standby === "off",
    notSetUp: sup.configured === false,
    stayingDown:
      sup.breakerTripped ||
      (sup.lastError !== undefined && sup.restartTimer === null && sup.launching === 0),
    bindFailed: failedBind,
    startable:
      !sup.shuttingDown &&
      sup.configured !== false &&
      !blocked &&
      !failedBind &&
      sup.decideRefusal() === null,
  };
}

export function cancelSettle(sup: SupervisorState): void {
  if (sup.settleTimer !== null) {
    clearTimeout(sup.settleTimer);
    sup.settleTimer = null;
  }
}

/**
 * Recompute presence (R2.1) and announce a transition with the timing R2.3
 * gives its predicate. `atOnce` is the run start's synchronous recompute and
 * the settle timer's re-evaluation. Total (R2.5).
 */
export function recomputePresence(sup: SupervisorState, atOnce: boolean): void {
  if (!ownershipEnabled()) return;
  try {
    sup.presenceRecomputes += 1;
    const bound = sup.lastRunBound; // (i)
    const isConfigured = sup.configured === true; // (ii)
    const notOff = sup.standby !== "off"; // (iii)
    const noBreaker = !sup.breakerTripped; // (iv)
    const noError = sup.lastError === undefined || sup.restartTimer !== null || sup.launching > 0; // (v)
    if (!noBreaker || !noError) sup.presenceErrorLatch = true;
    const present =
      !acpHeld(sup) &&
      [bound, isConfigured, notOff, noBreaker, noError, !sup.presenceErrorLatch].every(Boolean);
    const trip = sup.tripAtOnce;
    sup.tripAtOnce = false;
    if (sup.presenceSuppressed) {
      cancelSettle(sup);
      return;
    }
    if (present === sup.announcedPresent) {
      // A change that reverted before it was announced announces nothing.
      cancelSettle(sup);
      return;
    }
    if (!present && !atOnce && !trip && bound && notOff) {
      // Only (ii), (iv), (v) or the latch turned it: the settle. A settle
      // already pending keeps its start.
      if (sup.settleTimer === null) {
        sup.settleTimer = setTimeout(() => {
          sup.settleTimer = null;
          recomputePresence(sup, true);
        }, sup.presenceSettleMs);
        sup.settleTimer.unref?.();
      }
      return;
    }
    cancelSettle(sup);
    sup.announcedPresent = present;
    console.error(
      `[Launcher] Tandem's Claude is ${present ? "present" : "not present"} (ownership)`,
    );
    notifyEach(sup.presenceListeners, "presence", present);
  } catch (err) {
    console.error("[Launcher] Presence recompute failed (ignored):", err);
  }
}

/** The run start (R2.8), at the deferred bind point: after `confirmBind` has
 *  returned and the transport has recorded its bind. Conditions read here. */
export function deferredRunStart(sup: SupervisorState, rec: SpawnRecord): void {
  try {
    if (rec !== sup.latestRecord || rec.tornDown || rec.cause !== undefined) return;
    setLastRunBound(sup, true);
    sup.bindFailedLatch = false;
    sup.presenceErrorLatch = false;
    console.error("[Launcher] Tandem's Claude's run started: its spawn bound (ownership)");
    recomputePresence(sup, true);
    if (!sup.presenceSuppressed) notifyEach(sup.runStartListeners, "run-start");
  } catch (err) {
    console.error("[Launcher] Run start failed (ignored):", err);
  }
}

/** May this spawn be judged failed to bind (R1.4)? */
export function judgeable(sup: SupervisorState, rec: SpawnRecord): boolean {
  return (
    rec === sup.latestRecord &&
    !rec.everBound &&
    rec.windowStarted &&
    !rec.judged &&
    (rec.cause === undefined || rec.cause === "fault")
  );
}

/** The latest spawn failed to bind (R1.4, R1.5, R1.6). */
export function failBind(sup: SupervisorState, rec: SpawnRecord, reason: FailedBindReason): void {
  rec.judged = true;
  try {
    sup.bindFailedLatch = true;
    markFactsDirty(sup);
    setLastRunBound(sup, false);
    console.error(`[Launcher] Tandem's Claude's spawn did not bind: ${reason} (ownership)`);
    if (!sup.presenceSuppressed) notifyEach(sup.failedBindListeners, "failed-bind", reason);
  } catch (err) {
    console.error("[Launcher] Failed-bind judgement failed (ignored):", err);
  }
}

/** Site (b) of R1.4: a caller of `releaseTurnDelivery` that tears the
 *  active spawn down before its exit. Only a record not yet torn down. */
export function judgeActiveAtRelease(sup: SupervisorState): void {
  const rec = sup.activeTurnDelivery?.record;
  if (rec && !rec.tornDown && judgeable(sup, rec)) failBind(sup, rec, "torn-down-unbound");
}

/** `status()`'s failed-bind reason (#2358 PR 3b-2e1, ownership design
 *  §8.7). The flag is read here too, so a dark server reports nothing even
 *  if the latch were ever set. A diagnosis, not a choice: it rides beside
 *  `standby` and `restartPending` and changes neither; a `lastError`
 *  outranks it (the stopped arm leaves it off), as it outranks `standby`. */
export function bindFailed(sup: SupervisorState): boolean {
  return ownershipEnabled() && sup.bindFailedLatch;
}
