/** Whether startup may reopen a file, and what happens to its session after it did or did not. */

import { isStoreReadOnly } from "../annotations/store.js";
import { docIdFromPath } from "../mcp/document-model.js";
import { deleteSession, type SessionFileEntry } from "../session/manager.js";
import { markSettling, touchSession } from "../session/session-patch.js";
import { beginSettling, endSettling } from "../session/settling.js";
import { isShuttingDown } from "../shutdown-state.js";
import { tellNotMarked } from "./not-reopened.js";
import { getOpenDocs } from "./registry.js";
import { saveDocumentSession } from "./session-save.js";

/**
 * Reopen failures that can clear on their own, and so earn a `touchSession`
 * keeping the record in the next restore window.
 *
 * Everything absent is treated as permanent — notably `UNSUPPORTED_FORMAT` and `FILE_TOO_LARGE`
 * from `resolveAndValidatePath`, which fail identically on every boot. The list is deliberately an
 * ALLOWLIST rather than a denylist of the two known-permanent codes: a new permanent failure mode
 * added to the open path would otherwise silently join the retried-forever set, and the cost of
 * omitting a genuinely transient code is one un-restored tab that is still listed under Recent
 * sessions, while the cost of admitting a permanent one is a session file that the mtime-based GC
 * can never reclaim.
 */
const TRANSIENT_RESTORE_ERRORS = new Set([
  "EACCES", // antivirus or another process holding the file
  "EPERM", // same, as Windows spells it
  "EBUSY", // locked by another handle
  "EMFILE", // descriptor table exhausted this boot
  "ENFILE",
  "EIO", // transport blip on a network mount
  "ENETDOWN",
  "ENETUNREACH",
  "EHOSTDOWN",
  "EHOSTUNREACH",
  "ETIMEDOUT",
  "EAGAIN",
  "PARSE_BUSY", // restore's shared .md parse budget was spent before this file's parse began (#2610)
]);

/**
 * Whether a reopening of `session` is counted in its mark (#2900). Not one with
 * unsaved work, which reopens whatever its mark. Not in a second Tandem, which
 * must not write the files of the one that holds the store.
 */
const isCounted = (s: SessionFileEntry): boolean =>
  s.settling === "first" && !s.holdsUnsavedWork && !isStoreReadOnly();

/**
 * Whether startup may open `session`'s file now. One that was open for only
 * seconds when Tandem stopped is marked before it is opened (#2900): if opening
 * it stops Tandem again, the next start finds the mark and leaves it closed.
 * Without the mark on disk it stays closed this time, and the user is told.
 */
export async function mayReopen(
  session: SessionFileEntry,
  windowAnchor: number,
  canTellUser: boolean,
): Promise<boolean> {
  if (!isCounted(session)) return true;
  const { filePath } = session;
  if (await markSettling(filePath, "retried")) {
    beginSettling(filePath, "retried");
    return true;
  }
  if (canTellUser) tellNotMarked(filePath);
  await touchSession(filePath, windowAnchor);
  return false;
}

/**
 * After `session`'s document reopened: true when that was under another path,
 * and so without the unsaved edits this session holds. A Windows short spelling
 * is not one: its session moves to the long spelling as the document opens.
 *
 * Once the file has stayed open its session is written
 * without the mark, rather than when startup is over: a crash while a later file
 * opens must not be blamed on this one.
 */
export function noteReopened(
  session: SessionFileEntry,
  opened: { documentId: string; filePath: string },
): boolean {
  const { documentId, filePath } = opened;
  if (isCounted(session)) {
    beginSettling(filePath, "retried", () => {
      const state = getOpenDocs().get(documentId);
      if (!state || isShuttingDown()) return;
      saveDocumentSession(documentId, state).catch((err) => {
        console.error("[Tandem] Failed to unmark the session of %s:", filePath, err);
      });
    });
  }
  return session.holdsUnsavedWork && docIdFromPath(session.filePath) !== docIdFromPath(filePath);
}

/**
 * Keep, refresh or delete `session` after its document failed to reopen with
 * `err`. True when it holds unsaved edits and the failure will not clear on its
 * own: the caller then rescues them (`stranded-edits.ts`).
 */
export async function settleFailedRestore(
  session: SessionFileEntry,
  err: unknown,
  windowAnchor: number,
): Promise<boolean> {
  const { filePath, holdsUnsavedWork } = session;
  const code = (err as NodeJS.ErrnoException).code ?? "";
  // The file was refused and Tandem is still running, so the attempt doesn't count (#2900).
  if (isCounted(session)) {
    endSettling(filePath);
    // A mark that can't be undone would blame the file for stops that never happened.
    if (!(await markSettling(filePath, "first"))) await deleteSession(filePath);
  }
  if (TRANSIENT_RESTORE_ERRORS.has(code)) {
    console.error("[Tandem] Failed to restore %s:", filePath, err);
    // Keep the record in the next window, but ONLY for a failure that can
    // plausibly clear on its own. Without this it keeps its old `lastAccessed`
    // while every session that DID reopen is autosaved forward, so the next boot
    // finds it outside the window and never retries: one momentary lock costs
    // the tab permanently. Touching a PERMANENT failure would instead rewrite
    // its file every startup, and `cleanupSessions` ages records by MTIME, so
    // the 30-day sweep could never reclaim one.
    //
    // The window anchor, not `Date.now()`: this document did NOT open, so it
    // must not become what the next boot measures everything else against. A
    // restored document writes no session until `ensureAutoSave`'s first 60s
    // tick, so a crash before that tick would leave a failed session holding
    // the newest stamp on disk and drop the genuinely-restored ones.
    await touchSession(filePath, windowAnchor);
    return false;
  }
  if (holdsUnsavedWork) {
    // The only copy of those edits, so it stays, whatever happened to the file.
    console.error("[Tandem] Failed to restore %s, which has unsaved edits:", filePath, err);
    return true;
  }
  if (code === "ENOENT") {
    console.error("[Tandem] Skipping deleted file (removing stale session): %s", filePath);
    // `deleteSession` catches and logs per unlink, so it never rejects.
    void deleteSession(filePath);
  } else {
    console.error("[Tandem] Failed to restore %s:", filePath, err);
  }
  return false;
}
