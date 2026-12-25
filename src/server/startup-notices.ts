/**
 * Notices raised during startup, before any client can be connected.
 *
 * `pushNotification` only reaches subscribers present at the moment it fires,
 * and session restore runs before the server binds, so a notice pushed from
 * there reaches nobody. What lands here is instead written by
 * `handleNotifyStream` to EVERY stream that connects for the rest of this
 * process: a stale tab's EventSource can reconnect before the fresh one, and
 * tabs don't share tray state, so "first subscriber only" would hand the
 * notice to a background tab. Each notice carries a fixed `dedupKey`, so a tab
 * that reconnects shows one tray entry, not two — and adding a second notice
 * under the same `dedupKey` REPLACES the first rather than stacking.
 *
 * In-memory and per-process by design. A notice is only put here for a
 * condition that cannot outlive this process: the `.docx` session drop (ADR-053)
 * deletes the records it names, and a boot-time "not watching" warning
 * (#1662, `file-watcher.ts`) describes a handle that only this process holds.
 * The second kind can also stop being true while the process runs — a later
 * successful watch of that path, or the document being closed — so a notice
 * can be withdrawn (`removeStartupNotice`); a tab that already showed it keeps
 * its tray entry, but no tab that connects afterwards is told something false.
 */

import type { TandemNotification } from "../shared/types.js";

const notices: TandemNotification[] = [];
/** Called once, the first time the notice under that `dedupKey` is written to a
 *  stream. For a notice whose owner must know it was actually seen (#2404). */
const deliveryCallbacks = new Map<string, () => void>();
let restoreInProgress = false;
let restoreStartedAt = 0;

/** Register a notice; one with an existing `dedupKey` replaces that entry. */
export function addStartupNotice(notice: TandemNotification): void {
  if (notice.dedupKey !== undefined) {
    const at = notices.findIndex((n) => n.dedupKey === notice.dedupKey);
    if (at !== -1) {
      notices[at] = notice;
      return;
    }
  }
  notices.push(notice);
}

/** Withdraw the notice registered under `dedupKey`, if any. */
export function removeStartupNotice(dedupKey: string): void {
  deliveryCallbacks.delete(dedupKey);
  const at = notices.findIndex((n) => n.dedupKey === dedupKey);
  if (at !== -1) notices.splice(at, 1);
}

/**
 * Be told, once, when the notice currently registered under `dedupKey` is
 * first written to a notify stream. Register AFTER `addStartupNotice`; a later
 * registration under the same key replaces this one, and withdrawing the notice
 * drops it.
 */
export function onStartupNoticeDelivered(dedupKey: string, cb: () => void): void {
  deliveryCallbacks.set(dedupKey, cb);
}

/** `handleNotifyStream` calls this after writing a replayed notice to a stream. */
export function markStartupNoticeDelivered(notice: TandemNotification): void {
  if (notice.dedupKey === undefined) return;
  const cb = deliveryCallbacks.get(notice.dedupKey);
  if (!cb) return;
  deliveryCallbacks.delete(notice.dedupKey);
  try {
    cb();
  } catch (err) {
    console.error("[StartupNotices] delivery callback threw:", err);
  }
}

/** A copy, so a caller iterating it can't be disturbed by a later add. */
export function getStartupNotices(): readonly TandemNotification[] {
  return [...notices];
}

/**
 * Bracket boot-time session restore (`restoreOpenDocuments`). While it runs no
 * notify stream can exist yet, so a site whose live push would reach nobody
 * (the file watcher's "not watching" warning) registers here as well.
 */
export function beginStartupRestore(): void {
  restoreInProgress = true;
  restoreStartedAt = Date.now();
}

/**
 * When the running restore began, or null outside one. The Markdown parser
 * measures its shared boot budget from here (#2610 review): restore runs
 * before the bind, inside the desktop shell's 30 s health timeout.
 */
export function startupRestoreStartedAt(): number | null {
  return restoreInProgress ? restoreStartedAt : null;
}

export function endStartupRestore(): void {
  restoreInProgress = false;
}

export function isStartupRestoreInProgress(): boolean {
  return restoreInProgress;
}

/** Test seam: the module is process-global state. Also closes the restore window. */
export function clearStartupNotices(): void {
  notices.length = 0;
  deliveryCallbacks.clear();
  restoreInProgress = false;
}
