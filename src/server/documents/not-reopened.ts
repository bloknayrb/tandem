/** Sessions startup drops instead of reopening, and the notice that names them. */

import path from "node:path";
import { DOCX_EXTENSION } from "../../shared/constants.js";
import { generateNotificationId } from "../../shared/utils.js";
import { deleteSession, type SessionFileEntry } from "../session/manager.js";
import { addStartupNotice } from "../startup-notices.js";

export function isWordSession(s: SessionFileEntry): boolean {
  return path.extname(s.filePath).toLowerCase() === DOCX_EXTENSION;
}

function tellUser(dedupKey: string, message: string): void {
  addStartupNotice({
    id: generateNotificationId(),
    type: "documents-not-reopened",
    severity: "warning",
    message,
    dedupKey,
    timestamp: Date.now(),
  });
}

/**
 * Tandem no longer opens `.docx` (ADR-053, ADR-061), so a `.docx` session left
 * by an older version can never reopen. Bryan chose (2026-09-24) to drop that
 * state at upgrade rather than keep it or let it age out: every such session is
 * deleted, and the documents that would have reopened are named once. The
 * records are gone afterwards, so the notice does not repeat on the next boot —
 * except for a delete that fails, whose record survives and is honestly named
 * again.
 *
 * Only `restoreOpenDocuments`'s caller decides whether this runs: an HTTP start
 * with a writable store, the one start where a tab can be told. Annotation
 * envelopes and doc backups are left to their own mtime-based cleanups.
 */
export async function dropWordSessions(
  wouldReopen: SessionFileEntry[],
  outOfWindow: SessionFileEntry[],
): Promise<void> {
  // `deleteSession` catches and logs per unlink, so it never rejects.
  await Promise.all([...wouldReopen, ...outOfWindow].map((s) => deleteSession(s.filePath)));
  if (wouldReopen.length === 0) return;

  const names = wouldReopen.map((s) => path.basename(s.filePath)).join(", ");
  const count = wouldReopen.length;
  const discarded = wouldReopen.some((s) => s.holdsUnsavedWork)
    ? " Unsaved edits to them were discarded."
    : "";
  const message =
    `Tandem doesn't support Word documents, so ${count} ` +
    `document${count === 1 ? " wasn't" : "s weren't"} reopened: ${names}. ` +
    `Their files on disk were not changed.${discarded}`;
  console.error(`[Tandem] ${message}`);
  tellUser("docx-not-reopened", message);
}

/** `filePath` stayed closed because its session could not be marked first (`mayReopen`). */
export function tellNotMarked(filePath: string): void {
  tellUser(
    `not-marked:${filePath}`,
    `${path.basename(filePath)} wasn't reopened, because Tandem couldn't update what it remembers about it. ` +
      "The file on disk was not changed. Open it again to continue.",
  );
}

/** How many files the notice names before it counts the rest. */
const NAMED = 5;

/**
 * `restore` without the files Tandem already reopened once and stopped again
 * within seconds of doing so (`SessionData.settling`, #2900): one of them may be
 * what stops it. A file with unsaved work reopens regardless, because its
 * session is the only copy. Where no window can be told, the sessions stay, for
 * a start that can.
 */
export async function dropUnsettled(
  restore: SessionFileEntry[],
  canTellUser: boolean,
): Promise<SessionFileEntry[]> {
  const isUnsettled = (s: SessionFileEntry) => s.settling === "retried" && !s.holdsUnsavedWork;
  const dropped = restore.filter(isUnsettled);
  if (dropped.length === 0) return restore;

  const names = dropped.slice(0, NAMED).map((s) => path.basename(s.filePath));
  if (dropped.length > NAMED) names.push(`${dropped.length - NAMED} more`);
  const one = dropped.length === 1;
  const message =
    `Tandem stopped twice soon after opening ${names.join(", ")}, so ` +
    `${one ? "it wasn't" : "they weren't"} reopened. ` +
    `${one ? "The file on disk was" : "The files on disk were"} not changed. ` +
    `Open ${one ? "it" : "them"} again to retry.`;
  if (canTellUser) {
    console.error("[Tandem] %s", message);
    await Promise.all(dropped.map((s) => deleteSession(s.filePath)));
    tellUser("unsettled-not-reopened", message);
  } else {
    // Beside another Tandem the mark may be that one's, opening the file right now.
    console.error("[Tandem] Leaving %s closed: opening may stop Tandem.", names.join(", "));
  }
  return restore.filter((s) => !isUnsettled(s));
}
