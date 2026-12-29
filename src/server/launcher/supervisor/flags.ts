/**
 * The setters of the fields presence reads (each marks presence dirty), the lock every
 * lifecycle action runs under, and how a failed or refused start is recorded.
 *
 * Part of the launcher supervisor, which was one file until the tech-debt plan's step D4:
 * `../supervisor.ts` holds `createSupervisor` and the overview, and
 * `tests/server/launcher/supervisor-module-layers.test.ts` holds the layer order
 * (a file imports only files below it) and how the state objects may be used.
 */

import {
  type ActionsUnchecked,
  type LauncherErrorCode,
  type StartRefusal,
} from "../../../shared/launcher/contract.js";
import { type AiRefusal } from "../../license/ai-refusal.js";
import { LicenseRefusedError, RunFileGuardError } from "../supervisor-types.js";
import { markPresenceDirty } from "./presence.js";
import { type SupervisorState } from "./state.js";

/** Record the latest start's refusal, or that it was not refused. The exit
 * and its explanation arrive in either order, so a breaker that has already
 * tripped is renamed to match. */
export function settleStartRefusal(sup: SupervisorState, next: StartRefusal | null): void {
  sup.startRefusal = next;
  if (!sup.breakerTripped) return;
  if (next !== null && sup.lastError === "circuit-open") setLastError(sup, "start-refused");
  if (next === null && sup.lastError === "start-refused") setLastError(sup, "circuit-open");
}

/** The refusal the status shows: while Tandem retries, and once it gave up. */
export function shownStartRefusal(
  sup: SupervisorState,
  retrying: boolean,
): StartRefusal | undefined {
  return retrying || sup.lastError === "start-refused"
    ? (sup.startRefusal ?? undefined)
    : undefined;
}

/** `no-check` is a fact about the session, so it holds until the next spawn;
 * `no-verdict` holds until a turn whose actions were all checked. */
export function noteUncheckedActions(sup: SupervisorState, found: ActionsUnchecked | null): void {
  if (sup.actionsUnchecked !== "no-check") sup.actionsUnchecked = found ?? undefined;
}

export function withLock<T>(sup: SupervisorState, fn: () => Promise<T>): Promise<T> {
  const next = sup.opLock.then(fn, fn);
  sup.opLock = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

// --- Tandem's Claude's run state (#2358 PR 3b-1) -------------
//
// These are its setters; `presence.ts` computes it and ownership reads it.
// Every write below is flag-on only: flag off no spawn record exists, no
// timer is armed, nothing is recomputed, announced or logged, and each
// setter is exactly its assignment.

/** One writer per field presence reads (R2.9, pinned in
 *  `ownership-source-pins.test.ts`): each is assigned only inside its setter,
 *  except `status()`'s `cli-unusable` clear (Ruling H). */
export function setLastError(sup: SupervisorState, next: LauncherErrorCode | undefined): void {
  sup.lastError = next;
  markPresenceDirty(sup);
}

export function setBreakerTripped(sup: SupervisorState, next: boolean): void {
  sup.breakerTripped = next;
  markPresenceDirty(sup);
}

export function setConfigured(sup: SupervisorState, next: boolean): void {
  sup.configured = next;
  markPresenceDirty(sup);
}

export function setRestartTimer(sup: SupervisorState, next: NodeJS.Timeout | null): void {
  sup.restartTimer = next;
  markPresenceDirty(sup);
}

export function setLaunching(sup: SupervisorState, next: number): void {
  sup.launching = next;
  markPresenceDirty(sup);
}

/** Nulls it too, so the handle never outlives the timer it named (#2180). */
export function cancelRestartTimer(sup: SupervisorState): void {
  if (!sup.restartTimer) return;
  clearTimeout(sup.restartTimer);
  setRestartTimer(sup, null);
}

/**
 * A start that `respawn` threw out of, for the two starts nobody clicked (a
 * message, a setup Apply). A licence refusal is already recorded. Any other
 * throw — the settings or plan read — records nothing on its own, so record
 * `spawn-failed`: otherwise the pill still offers Start as if nothing had
 * been tried.
 */
export function recordStartThrow(sup: SupervisorState, err: unknown, label: string): void {
  if (err instanceof LicenseRefusedError) {
    console.error(`[Launcher] ${label}: unlicensed`);
    return;
  }
  if (sup.child === null && sup.lastError === undefined) setLastError(sup, "spawn-failed");
  // The run files' read-back has logged its one line already (`spawnOnce`).
  if (!(err instanceof RunFileGuardError)) console.error(`[Launcher] ${label}:`, err);
}

/**
 * Record a licence refusal. `lastRefusal` always takes it: it is what the
 * routes answer with and what `resumeAfterLicence` keys on. `lastError`
 * takes `"unlicensed"` only when it holds no other code: `spawn-failed`,
 * `stop-failed` and the breaker's codes are real diagnoses the refusal must
 * not hide from the status chip.
 */
export function recordLicenceRefusal(sup: SupervisorState, refusal: AiRefusal): void {
  sup.lastRefusal = refusal;
  if (sup.lastError !== undefined && sup.lastError !== "unlicensed") return;
  setLastError(sup, "unlicensed");
}
