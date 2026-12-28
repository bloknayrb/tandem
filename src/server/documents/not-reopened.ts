/** Sessions startup drops instead of reopening, and the notice that names them. */

import path from "node:path";
import { DOCX_EXTENSION } from "../../shared/constants.js";
import { generateNotificationId } from "../../shared/utils.js";
import { deleteSession, type SessionFileEntry, touchSession } from "../session/manager.js";
import { addStartupNotice } from "../startup-notices.js";
import { noteReopening, readJustOpened } from "./just-opened.js";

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

const fileName = (s: SessionFileEntry) => path.basename(s.filePath.replace(/\\/g, "/"));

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

  const names = wouldReopen.map(fileName).join(", ");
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

/** How many files a notice names before it counts the rest. */
const NAMED = 5;

function nameThem(sessions: SessionFileEntry[]): { names: string; one: boolean } {
  const names = sessions.slice(0, NAMED).map(fileName);
  if (sessions.length > NAMED) names.push(`${sessions.length - NAMED} more`);
  return { names: names.join(", "), one: sessions.length === 1 };
}

/** Tandem stopped within seconds of opening each, and again as it reopened them. */
async function leaveClosed(dropped: SessionFileEntry[]): Promise<void> {
  const { names, one } = nameThem(dropped);
  const message =
    `Tandem stopped twice soon after opening ${names}, so ` +
    `${one ? "it wasn't" : "they weren't"} reopened. ` +
    `${one ? "The file on disk was" : "The files on disk were"} not changed. ` +
    `Open ${one ? "it" : "them"} again to retry.`;
  console.error("[Tandem] %s", message);
  await Promise.all(dropped.map((s) => deleteSession(s.filePath)));
  tellUser("unsettled-not-reopened", message);
}

/**
 * `restore` without the files that may be what stopped Tandem: those the last
 * start was itself reopening, seconds after the start before had opened them
 * (`just-opened.ts`, #2900). A file with unsaved work reopens regardless,
 * because its session is the only copy. Where no window can be told, they stay
 * closed but are not forgotten, for a start that can tell.
 */
export async function withoutSuspects(
  restore: SessionFileEntry[],
  windowAnchor: number,
  canTellUser: boolean,
): Promise<SessionFileEntry[]> {
  const justOpened = readJustOpened();
  const suspects = restore.filter((s) => justOpened.has(s.filePath) && !s.holdsUnsavedWork);
  const isStopped = (s: SessionFileEntry) => justOpened.get(s.filePath) === "reopening";
  const dropped = suspects.filter(isStopped);
  if (dropped.length > 0 && canTellUser) await leaveClosed(dropped);
  else if (dropped.length > 0) {
    console.error("[Tandem] Leaving %s closed: opening may stop Tandem.", nameThem(dropped).names);
    for (const s of dropped) await touchSession(s.filePath, windowAnchor);
  }

  const retried = suspects.filter((s) => !isStopped(s));
  const recorded = noteReopening(
    retried.map((s) => s.filePath),
    // Kept listed: deleting a session can fail, and one that is gone is dropped at the next start.
    dropped.map((s) => s.filePath),
  );
  if (recorded || retried.length === 0) {
    return restore.filter((s) => !dropped.includes(s));
  }
  // Without the record, one that stops Tandem would do so at every start.
  const { names, one } = nameThem(retried);
  const message =
    `${names} ${one ? "wasn't" : "weren't"} reopened, because Tandem couldn't write to its data folder. ` +
    `${one ? "The file on disk was" : "The files on disk were"} not changed. ` +
    `Open ${one ? "it" : "them"} again to continue.`;
  console.error("[Tandem] %s", message);
  if (canTellUser) tellUser("not-recorded", message);
  for (const s of retried) await touchSession(s.filePath, windowAnchor);
  return restore.filter((s) => !suspects.includes(s));
}
