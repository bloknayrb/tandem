/**
 * The standby watch (a stopped Claude started by a message), start-or-wake and `requestWake`
 * (ownership's two entries), and the local-period and managed-agent switches.
 *
 * Part of the launcher supervisor, which was one file until the tech-debt plan's step D4:
 * `../supervisor.ts` holds `createSupervisor` and the overview, and
 * `tests/server/launcher/supervisor-module-layers.test.ts` holds the layer order
 * (a file imports only files below it) and how the state objects may be used.
 */

import { type TandemEvent } from "../../../shared/events/types.js";
import { isStartWorthy } from "../../../shared/events/wake-scope.js";
import { type LauncherStandby } from "../../../shared/launcher/contract.js";
import { ownershipEnabled } from "../../ownership-flag.js";
import { errorName, isOwnershipStartEvent } from "../spawn-args.js";
import { START_OR_WAKE_CAUSES, type StartOrWakeCause } from "../supervisor-options.js";
import { setCause } from "./events.js";
import { recordStartThrow, withLock } from "./flags.js";
import {
  acpHeld,
  anotherAiOn,
  armGapWatch,
  disarmGapWatch,
  isAlive,
  localHeld,
  releaseTurnDelivery,
  startHeld,
} from "./holds.js";
import {
  judgeActiveAtRelease,
  markFactsDirty,
  markPresenceDirty,
  recomputePresence,
} from "./presence.js";
import { onRestartFailed, startInternal } from "./run.js";
import { readSettingsNow } from "./settings-io.js";
import { type SupervisorState } from "./state.js";
import { respawn, stopInternal } from "./stop.js";

/**
 * A follow-up that is start-worthy only through `threadAnswered` (#2360 PR
 * B; Bryan's Q6, ownership on only: dark the field is never set) and that is
 * not work for Tandem's Claude: its thread's answer may be another
 * session's, on a document another session holds, where a start would be
 * handed nothing. Such an event takes today's start arm only when the
 * waiting decision (`tandemWorkWaiting`, synchronous) says Tandem's Claude
 * has work; otherwise it falls through to start-or-wake, which decides the
 * same way at its pass. A reply on Claude's own annotation and chat keep
 * master's arm. Asked only of an event `isStartWorthy` passed, so a user
 * reply whose parent is not Claude's here is one carrying `threadAnswered`.
 */
function followUpNotOurs(sup: SupervisorState, event: TandemEvent): boolean {
  return (
    event.type === "annotation:reply" &&
    event.payload.parentAuthor !== "claude" &&
    !workIsWaiting(sup)
  );
}

export function setStandby(sup: SupervisorState, next: LauncherStandby | undefined): void {
  sup.standby = next;
  markPresenceDirty(sup);
  sup.standbyByLocalPeriod = false;
  if (next === undefined) {
    sup.standbyUnsubscribe?.();
    sup.standbyUnsubscribe = null;
    return;
  }
  if (sup.standbyUnsubscribe) return;
  sup.standbyUnsubscribe = sup.subscribeDuringStandby((event) => {
    // `standby` is re-read although the watch is armed only while it is set:
    // a fan-out already in progress can still reach a callback that an
    // earlier subscriber's handler unsubscribed.
    // Never beside a tripped breaker: a chat is not a decision to retry a
    // Claude that kept crashing, and a message start must not leave the
    // breaker tripped under a running child either (a later crash would then
    // get no restart and no diagnosis). Start, which resets it, is the way.
    if (sup.standby === undefined || sup.breakerTripped) return;
    if (!isStartWorthy(event) || anotherAiOn(sup) || followUpNotOurs(sup, event)) {
      // The widened arm (#2358 PR 3b-2b2), flag on only: what today's rule
      // declines is handed to start-or-wake, which drops it at Off or a
      // licence refusal and starts or wakes only for work waiting for
      // Tandem's Claude, whether or not another AI is on (design §8.3,
      // §8.4). Flag off this returns exactly as master did.
      if (ownershipEnabled() && isOwnershipStartEvent(event)) startOrWake(sup, "user-annotation");
      return;
    }
    sup.wakeOwedAcrossSpawns = true;
    // Coalesces only with a pass today's arm already owes, queued or
    // running. A pass only start-or-wake owes is not one (#2358 PR
    // 3b-2b1a, R3.1): the chat gets its own pass, queued now, behind every
    // lock operation queued before it, as on master.
    if (sup.messageStartQueued) return;
    sup.messageStartQueued = true;
    markFactsDirty(sup);
    // `startForMessage` catches what it can; this catches the rest, because
    // an unhandled rejection exits the server (#2125).
    startForMessage(sup, true).catch((err: unknown) => {
      console.error("[Launcher] Starting Claude for a message failed:", err);
    });
  });
}

/** Start Tandem's Claude for a message that reached it in standby (#2196).
 * Never throws: it runs off the event fan-out, which has no caller to report
 * to, so a failure is left where the user can see it — `lastError`, or the
 * licence and not-configured states `respawn` already records.
 *
 * The start pass (#2358 PR 3b-2a, 3b-2b1a). `owedByMessage` is fixed when
 * the pass is queued: true for the pass today's arm owes (the standby
 * watch's, Q), false for one only start-or-wake owes (P, flag on only).
 * Today's arm is decided only by its own pass, at the lock position the
 * chat's acceptance gave it, never by P (R3.2). Start-or-wake
 * (`startOrWakeOwed`) joins whichever pass reads it first; its share runs
 * only when today's arm did not start. */
async function startForMessage(sup: SupervisorState, owedByMessage: boolean): Promise<void> {
  sup.passesQueued += 1;
  markFactsDirty(sup);
  await withLock(sup, async () => {
    // What start-or-wake owes is consumed here, at the pass's read (R2.7).
    // Flag off it is never raised, so the pass below is master's.
    const owedByStartOrWake = sup.startOrWakeOwed;
    sup.startOrWakeOwed = false;
    if (ownershipEnabled()) sup.startPasses += 1;
    // Re-checked under the lock: the user's own Start, a shutdown or another
    // AI attaching may all have landed while this waited. Flag off
    // `owedByMessage` is always true (the watch is the only queuer), as
    // master's `messageStartQueued` always was here.
    if (
      acpHeld(sup) ||
      !owedByMessage ||
      sup.shuttingDown ||
      sup.standby === undefined ||
      sup.breakerTripped ||
      isAlive(sup) ||
      anotherAiOn(sup)
    ) {
      if (owedByStartOrWake) await startOrWakeStep(sup);
      return;
    }
    console.error("[Launcher] A message arrived while Claude was stopped — starting it");
    // Owed again here, not only in the watch: a Turn off that took the lock
    // between the message and this start cleared it (#1866), and this start
    // still exists only to answer that message.
    sup.wakeOwedAcrossSpawns = true;
    try {
      const result = await respawn(sup, undefined, undefined, {
        clearSession: false,
        byMessage: true,
      });
      if (!result.spawned) {
        console.error(`[Launcher] Could not start Claude for the message: ${result.why}`);
      }
    } catch (err) {
      recordStartThrow(sup, err, "Could not start Claude for the message");
    }
  }).finally(() => {
    // Only today's arm's own pass lowers its pending state (R3.2): a chat
    // accepted while this pass ran was coalesced into it, and its wake was
    // owed synchronously by the watch, so it is cleared, not re-queued. A
    // start-or-wake-only pass leaves it alone: a chat's pass queued behind
    // this one still reads as Starting.
    if (owedByMessage) sup.messageStartQueued = false;
    sup.passesQueued -= 1;
    markFactsDirty(sup);
    // Start-or-wake raised again while passes were in flight: exactly one
    // more pass, queued by the last of them to end (R2.7, R3.3). A pass
    // still queued reads it first. Never raised flag off.
    if (sup.startOrWakeOwed && sup.passesQueued === 0) queueStartPass(sup);
  });
}

/** Queue a pass only start-or-wake owes. Ends in a catch: nothing awaits it
 *  (#2125). */
function queueStartPass(sup: SupervisorState): void {
  startForMessage(sup, false).catch((err: unknown) => {
    console.error(`[Launcher] The start pass failed: ${errorName(err)}`);
  });
}

/** The waiting decision, total: absent or throwing reads as nothing
 *  waiting (R2.9). */
function workIsWaiting(sup: SupervisorState): boolean {
  try {
    return sup.opts.workWaiting?.() === true;
  } catch (err) {
    console.error(
      `[Launcher] The waiting decision threw (read as nothing waiting): ${errorName(err)}`,
    );
    return false;
  }
}

/**
 * Start-or-wake's share of a pass (#2358 PR 3b-2a, R2.4-R2.6), under the op
 * lock, after today's arm declined (or did not owe the pass). Flag on only:
 * `startOrWakeOwed` is never raised flag off. Never starts past another AI
 * while the live standby is Off or nothing is waiting.
 */
async function startOrWakeStep(sup: SupervisorState): Promise<void> {
  if (acpHeld(sup)) return;
  const cause = sup.startOrWakeCause ?? "document";
  // Waiting first: nothing waiting, nothing is woken or started (R2.4).
  if (!workIsWaiting(sup)) return;
  // A live child is woken, never started (R1 applies its own refusals) —
  // unless shutdown has begun since the call: its stop is queued behind
  // this pass and would kill the child the wake was written to.
  if (isAlive(sup)) {
    if (!sup.shuttingDown) requestWake(sup);
    return;
  }
  // No standby: a restart is pending or under way, or nothing is (R2.5).
  // Only a pending restart timer (breaker not tripped) is owed the wake;
  // its spawn writes it. `launching > 0` and a delivery-killed child whose
  // exit has not landed owe nothing: the next bind's take-back covers them.
  if (sup.standby === undefined) {
    if (sup.restartTimer !== null && !sup.breakerTripped) sup.wakeOwedAcrossSpawns = true;
    return;
  }
  // The live standby, read here (design §8.1): Off is Off, whoever else is
  // attached. Another AI being on does not stop this start (R2.4).
  if (sup.standby === "off" || sup.shuttingDown || sup.breakerTripped) return;
  console.error(`[Launcher] Work is waiting for Tandem's Claude (${cause}) — trying to start it`);
  // Owed after the guard, as `startForMessage` does: a start refused in
  // `respawn` keeps it, and licence activation writes it (R2.6).
  sup.wakeOwedAcrossSpawns = true;
  try {
    // Held by a local period as `work`, not `message` (#2358 piece 36): the
    // switch back decides it by its own rule.
    const result = await respawn(sup, undefined, undefined, {
      clearSession: false,
      byMessage: true,
      heldAs: "work",
    });
    if (!result.spawned) {
      console.error(`[Launcher] Could not start Claude for waiting work: ${result.why}`);
    }
  } catch (err) {
    recordStartThrow(sup, err, "Could not start Claude for waiting work");
  }
}

/**
 * See `Supervisor.startOrWake` (#2358 PR 3b-2a, R2.1, R2.2, R2.12). Dropped
 * at the call — nothing recorded, no pass — flag off, during shutdown, when
 * the live standby is Off, or when the licence refuses (a licence activated
 * later therefore starts nothing for it). Otherwise it joins any pass
 * queued or running (a chat's own pass included, 3b-2b1a R3.3), queuing
 * one only when none is: a burst is one pass.
 */
export function startOrWake(sup: SupervisorState, cause: StartOrWakeCause): void {
  try {
    if (!ownershipEnabled()) return;
    if (sup.shuttingDown || sup.standby === "off" || acpHeld(sup)) return;
    if (sup.decideRefusal() !== null) return;
    sup.startOrWakeOwed = true;
    sup.startOrWakeCause = START_OR_WAKE_CAUSES.has(cause) ? cause : "other";
    if (sup.passesQueued > 0) return;
    console.error(`[Launcher] Start-or-wake queued (${sup.startOrWakeCause})`);
    queueStartPass(sup);
  } catch (err) {
    console.error(`[Launcher] Start-or-wake failed (dropped): ${errorName(err)}`);
  }
}

/**
 * See `Supervisor.requestWake` (#2358 PR 3b-2a, R1). A live child only
 * (R1.4); the spawn's writer then checks the licence (R1.2) and its own
 * local-period guard (R1.3: this does not go through the event queue, which
 * is what withholds an event's wake there). The wake itself is the spawn's:
 * one now when idle, one follow-up after the running turn's `result`
 * otherwise, owed on that spawn when the write cannot be attempted (R1.1).
 *
 * It does NOT ask the waiting decision and is not Solo-gated: every caller
 * owes that screen first (design §8.5, where Solo protection lives). The
 * start pass asks it before calling here; ownership's take-back asks
 * `tandemWorkWaiting` (#2358 PR 3b-2b4b).
 */
export function requestWake(sup: SupervisorState): void {
  try {
    if (!ownershipEnabled()) return;
    if (!isAlive(sup)) return;
    sup.activeTurnDelivery?.requestWake();
  } catch (err) {
    console.error(`[Launcher] Wake request failed (dropped): ${errorName(err)}`);
  }
}

/**
 * A switch of who answers Tandem chat (#1123 A2). To the local model: every
 * wake owed now is cleared (R4.2) — the running spawn's pending wake and
 * the one owed across spawns, which is also the gap watch's raise — and a
 * turn in flight finishes (decision 9). Back to Claude: wakes the
 * supervisor raised itself meanwhile are cleared, so the switch back adds
 * no second wake; then
 *  - the user's own switch back (R5.1) runs every start the local period
 *    held, once, unless Claude is turned off or the user stopped it, and a
 *    held boot only in the automatic mode; the started Claude's first turn
 *    is its one wake (an owed greeting first, else the bootstrap when
 *    fresh or the wake prompt when resumed). A running Claude is woken by
 *    the switch-back wake the push path carries, not here.
 *  - an unasked one (R5.4) starts and wakes nothing: a held start becomes
 *    the `awaiting-start` standby, watch armed.
 * Either way, with no Claude running, a wake is owed to whatever starts it
 * next, so the user's next chat or Start hands what is owed (R5.1, R5.4).
 */
export function onLocalPeriodChange(
  sup: SupervisorState,
  change: { to: "local" } | { to: "claude"; asked: boolean },
): void {
  sup.localSwitchCount += 1;
  sup.wakeOwedAcrossSpawns = false;
  sup.activeTurnDelivery?.clearOwedWakes();
  if (change.to === "local") return;
  if (isAlive(sup)) {
    sup.heldStarts.clear();
    return;
  }
  if (!sup.userStopped && sup.standby !== "off") sup.wakeOwedAcrossSpawns = true;
  // An unasked switch back starts nothing (decision 8, R5.4): the held starts
  // stay recorded beside their `awaiting-start` standby, so the user's own
  // next switch back — after a later local period — still starts them (the
  // review session's ruling, item 13), and a setup Apply is still honoured
  // (item 14). A chat or the user's Start in between starts Claude as any
  // standby does, and that spawn clears them.
  if (!change.asked || sup.heldStarts.size === 0) return;
  const mine = sup.localSwitchCount;
  // The held kinds stay in `heldStarts` while this start waits for the op
  // lock, so a later switch back sees them too (round-1 re-review B2). A
  // start that finds a later switch happened meanwhile does nothing: that
  // switch decides (item 5) — a later own switch back queued its own start,
  // and anything else leaves the kinds held.
  withLock(sup, async () => {
    if (sup.localSwitchCount !== mine || localHeld(sup)) return;
    if (sup.shuttingDown || sup.userStopped || isAlive(sup) || sup.breakerTripped) {
      sup.heldStarts.clear();
      return;
    }
    const settings = await readSettingsNow(sup);
    if (sup.localSwitchCount !== mine || localHeld(sup)) return;
    if (settings.startMode === "off" || sup.userStopped || isAlive(sup)) {
      sup.heldStarts.clear();
      return;
    }
    const held = new Set(sup.heldStarts);
    sup.heldStarts.clear();
    sup.wakeOwedAcrossSpawns = true;
    const automatic =
      held.has("crash") ||
      held.has("licence") ||
      (held.has("boot") && settings.startMode === "auto");
    if (automatic) {
      const kind = held.has("crash") ? "crash" : held.has("licence") ? "licence" : "boot";
      console.error("[Launcher] Tandem chat is answered by Claude again — starting Claude");
      const epoch = sup.stopEpoch;
      try {
        await startInternal(sup, epoch, settings, kind);
      } catch (err) {
        onRestartFailed(sup, err, epoch);
      }
      return;
    }
    // A start held for Tandem's Claude's own work (#2358 piece 36; Bryan,
    // 2026-11-17: "Yes, unless Claude is Off", refined by "Yes, only if
    // still waiting"): asked again here whether anything is still waiting,
    // and started whether or not another AI is attached. Off, a user stop
    // and a crash breaker were refused above; flag off nothing holds it.
    // Asked only when it decides: a chat's own start below runs first when
    // it may, and covers whatever is waiting.
    const forMessage = held.has("message") && sup.standby !== undefined && !anotherAiOn(sup);
    const askWork = !forMessage && held.has("work") && ownershipEnabled();
    const workStillWaiting = askWork && workIsWaiting(sup);
    const forWork = workStillWaiting && sup.standby !== undefined;
    if (forMessage || forWork) {
      console.error(
        forMessage
          ? "[Launcher] Tandem chat is answered by Claude again — starting Claude for the message"
          : "[Launcher] Tandem chat is answered by Claude again — starting Claude for waiting work",
      );
      try {
        await respawn(sup, undefined, undefined, {
          clearSession: false,
          byMessage: true,
          heldAs: forMessage ? "message" : "work",
        });
      } catch (err) {
        recordStartThrow(
          sup,
          err,
          forMessage
            ? "Could not start Claude for the message"
            : "Could not start Claude for waiting work",
        );
      }
    } else if (askWork && !workStillWaiting) {
      console.error(
        "[Launcher] Tandem chat is answered by Claude again — nothing is waiting for Claude, not starting it",
      );
    }
  }).catch((err: unknown) => {
    console.error("[Launcher] Starting Claude at the switch back failed:", err);
  });
}

export async function onAcpHoldChange(sup: SupervisorState, held: boolean): Promise<void> {
  // The selection may have changed again while this waited for the lock.
  if (sup.shuttingDown || held !== acpHeld(sup)) return;
  if (!held) return startAfterAcp(sup);
  sup.heldStarts.clear();
  setCause(sup.activeTurnDelivery?.record, "deliberate");
  judgeActiveAtRelease(sup);
  releaseTurnDelivery(sup);
  disarmGapWatch(sup);
  await stopInternal(sup);
  recomputePresence(sup, true);
}

async function startAfterAcp(sup: SupervisorState): Promise<void> {
  recomputePresence(sup, true);
  const settings = await readSettingsNow(sup);
  if (sup.breakerTripped || sup.lastError === "stop-failed") return; // the old one may still be running
  if (sup.shuttingDown || sup.userStopped || isAlive(sup) || startHeld(sup)) return;
  if (settings.startMode === "auto") {
    // Read before the start, as the restart timer does: read in the catch,
    // it could never differ from the epoch the handler compares it with.
    const epoch = sup.stopEpoch;
    await startInternal(sup, epoch, settings, "boot").catch((err) =>
      onRestartFailed(sup, err, epoch),
    );
  } else if (settings.startMode === "on-click") {
    setStandby(sup, "awaiting-start");
    armGapWatch(sup);
  }
}
