/** What happens to a session whose document did not reopen at startup. */

import { docIdFromPath } from "../mcp/document-model.js";
import { deleteSession, type SessionFileEntry, touchSession } from "../session/manager.js";
import { noteRefused } from "./just-opened.js";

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
  noteRefused(filePath);
  const code = (err as NodeJS.ErrnoException).code ?? "";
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

/**
 * True when restoring `session` opened a document under another path, and so
 * without the unsaved edits this session holds. A Windows short spelling is not
 * one: its session moves to the long spelling as the document opens.
 */
export function leavesEditsBehind(
  session: SessionFileEntry,
  opened: { filePath: string },
): boolean {
  return (
    session.holdsUnsavedWork && docIdFromPath(session.filePath) !== docIdFromPath(opened.filePath)
  );
}
