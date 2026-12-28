/**
 * The holds that keep Claude down or a start waiting (a local-model period, the managed agent,
 * another AI), the gap watch, and small helpers every later file uses.
 *
 * Part of the launcher supervisor, which was one file until the tech-debt plan's step D4:
 * `../supervisor.ts` holds `createSupervisor` and the overview, and
 * `tests/server/launcher/supervisor-module-layers.test.ts` holds the layer order
 * (a file imports only files below it) and how the state objects may be used.
 */

import { type ChildProcess } from "node:child_process";
import { isWakeWorthy } from "../../../shared/events/wake-scope.js";
import { type LauncherStandby } from "../../../shared/launcher/contract.js";
import { acpPeriodHeld } from "../acp-hold.js";
import { deleteRunFile } from "../run-files.js";
import { type HeldStart } from "../supervisor-types.js";
import { type SupervisorState } from "./state.js";

export function deleteRunFileTracked(sup: SupervisorState, file: string): void {
  const p = deleteRunFile(file).finally(() => sup.pendingRunFileDeletes.delete(p));
  sup.pendingRunFileDeletes.add(p);
}

/** Guard 1 of #1123 A2, read live; a throw reads as not held. */
export function localHeld(sup: SupervisorState): boolean {
  try {
    return sup.opts.localPeriod?.held() === true;
  } catch {
    return false;
  }
}

/** ADR-060: true while a managed ACP agent (OpenCode) is the selected managed agent. */
export const acpHeld = (sup: SupervisorState): boolean => acpPeriodHeld(sup.opts);

/** An automatic start must wait: another agent or a local model has the chat. */
export const startHeld = (sup: SupervisorState): boolean => acpHeld(sup) || localHeld(sup);

export const otherAiHolds = (sup: SupervisorState): boolean => acpHeld(sup) || anotherAiOn(sup);

/** Only the local period runs its held starts later; an agent switch re-decides. */
export function recordHeldStart(
  sup: SupervisorState,
  kind: Parameters<typeof holdForLocalPeriod>[1],
): void {
  if (!acpHeld(sup)) holdForLocalPeriod(sup, kind);
}

export function skipsSafetyCheck(sup: SupervisorState): boolean {
  return !sup.safetyCheckForcedOn && sup.lastGoodSettings?.skipSafetyCheck === true;
}

export function noteSafetyCheckOfSpawn(sup: SupervisorState, skipped: boolean): void {
  sup.spawnedSkippingCheck = skipped;
  if (!skipped) return;
  console.error(
    "[Launcher] Claude may edit and save open documents without Claude Code's safety check (Settings, AI Assistant)",
  );
}

/** Send an INTENTIONAL kill: recorded first, and only while the reaper has not
 * exited, so an exit that already happened is never read as ours. Throws as
 * `kill` does; callers keep their own try/catch. Fault kills do not come
 * here — see `shouldClearSession`'s `commandedKill`. */
export function commandKill(sup: SupervisorState, c: ChildProcess, sig: NodeJS.Signals): void {
  if (c.exitCode === null && c.signalCode === null) sup.commandedKills.add(c);
  c.kill(sig);
}

/** An explicit user Start or Restart: earlier crashes no longer count toward
 * the one-retry allowance. */
export function resetCrashAllowance(sup: SupervisorState): void {
  sup.uncommandedDeaths = null;
}

/** Release the active spawn's subscription, whatever state its process is in.
 * Idempotent — the `exit` handler normally gets here first. */
export function releaseTurnDelivery(sup: SupervisorState): void {
  sup.activeTurnDelivery?.teardown();
  sup.activeTurnDelivery = null;
}

export function armGapWatch(sup: SupervisorState): void {
  if (sup.gapUnsubscribe) return;
  sup.gapUnsubscribe = sup.subscribeDuringGap((event) => {
    if (isWakeWorthy(event)) sup.wakeOwedAcrossSpawns = true;
  });
}

export function disarmGapWatch(sup: SupervisorState): void {
  sup.gapUnsubscribe?.();
  sup.gapUnsubscribe = null;
}

/** Is an AI other than Tandem's own last child live? */
export function anotherAiOn(sup: SupervisorState): boolean {
  return sup.otherAiAttached(sup.ownChildSessionIds);
}

/** Enter a standby with no child to stop. `off` owes nothing (#1866), so it
 * drops the gap watch; `awaiting-start` keeps it, so a message sent before the
 * first Start is waiting for the spawn that Start makes. */
export function holdInStandby(sup: SupervisorState, kind: LauncherStandby): void {
  sup.up.setStandby(kind);
  if (kind === "off") {
    sup.wakeOwedAcrossSpawns = false;
    disarmGapWatch(sup);
  }
}

/** Record a start the local period held, and say so in the standby
 *  (`awaiting-start`, unless a standby is already set — an idle or
 *  awaiting-start one is kept as it is). */
export function holdForLocalPeriod(sup: SupervisorState, kind: HeldStart): void {
  sup.heldStarts.add(kind);
  if (sup.standby === undefined) {
    sup.up.setStandby("awaiting-start");
    sup.standbyByLocalPeriod = true;
  }
  console.error(
    `[Launcher] Tandem chat is answered by a local model — not starting Claude (${kind}) until it is answered by Claude again`,
  );
}

export function isAlive(sup: SupervisorState): boolean {
  return (
    sup.child !== null &&
    !sup.child.killed &&
    sup.child.exitCode === null &&
    sup.child.signalCode === null
  );
}
