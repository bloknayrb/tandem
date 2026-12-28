/**
 * Rewriting one field of a stored session without opening its document. Used
 * by startup restore only (`documents/restore-failure.ts`).
 */

import fs from "node:fs/promises";
import type { SessionData } from "../../shared/types.js";
import { atomicWrite } from "../file-io/index.js";
import { loadSessionWithPath, SESSION_FILE_WRITE } from "./manager.js";
import { noteSessionRewritten } from "./save-skip.js";

/**
 * Set a session's `lastAccessed` to `stamp`, leaving every other field alone.
 *
 * Exists for one caller: `restoreOpenDocuments`, when reopening a document
 * fails for a reason that could clear on its own — an antivirus lock, an
 * unmounted network drive, a file held by another process. Without this the
 * record is frozen at its old timestamp while every session that DID reopen is
 * autosaved forward, so one transient failure pushes the document outside the
 * restore window permanently and it is never retried. Moving the stamp says
 * "this was part of the working set even though it would not open", which is
 * true.
 *
 * **The caller supplies `stamp`, and passes the window anchor rather than
 * `Date.now()`.** This document did not open, so it must not become the anchor
 * the NEXT boot measures every other session against: a restored document
 * writes no session file until `ensureAutoSave`'s first 60s tick, so a crash
 * inside that first minute would otherwise leave the failed session holding the
 * newest stamp on disk and drop the genuinely-restored ones. Taking the value
 * as a parameter also keeps this function free of a clock the tests would have
 * to fake.
 *
 * Three things here are load-bearing and none is obvious:
 *
 * 1. **The path comes from `loadSessionWithPath`, never from `sessionPathFor`.**
 *    Inside the #1750 migration window a document can have a file under BOTH
 *    the hashed and the `encodeURIComponent` name, and `listSessionFilePaths`
 *    picks between them by newer MTIME (`dedupeByFilePath`). `loadSessionWithPath`
 *    applies the same MTIME criterion, so routing through it is what keeps this
 *    bump on the record the restore list actually read. Re-deriving the path
 *    would write the new-key file while the legacy file is the live one — the
 *    bump lands nowhere and the failure this function exists to prevent
 *    recurs, silently.
 * 2. **`atomicWrite`, not `fs.writeFile`.** Every other whole-record session
 *    write in this module is atomic; a torn write here would leave unparseable
 *    JSON where a recoverable document used to be.
 * 3. **It never throws.** The only call site is inside the `catch` of
 *    `restoreOpenDocuments`'s loop, whose sole outer handler is a bare
 *    `.catch` in `index.ts`. A throw escaping here would abandon every session
 *    later in the iteration — one bad file silently costing all the tabs after
 *    it, which is far worse than the single-tab loss this is fixing.
 */
export async function touchSession(filePath: string, stamp: number): Promise<void> {
  try {
    // Never move a stamp BACKWARDS: `stamp` is the window anchor, and a record
    // already newer than it is one this call has no business aging.
    await patchSession(filePath, (session) =>
      session.lastAccessed >= stamp ? null : { ...session, lastAccessed: stamp },
    );
  } catch (err) {
    console.error("[Tandem] Failed to refresh session timestamp for %s:", filePath, err);
  }
}

/**
 * Set a session's `settling` mark (#2900). Never throws; false when it could not
 * be written, and then the caller must not open the file. A session that has gone
 * since it was listed needs no mark. The file keeps its
 * modification time, which is what the 30-day sweep goes by: a file that can
 * never reopen is marked at every start.
 */
export async function markSettling(
  filePath: string,
  settling: NonNullable<SessionData["settling"]>,
): Promise<boolean> {
  try {
    await patchSession(filePath, (session) => ({ ...session, settling }), true);
    return true;
  } catch (err) {
    console.error("[Tandem] Failed to mark the session of %s:", filePath, err);
    return false;
  }
}

/** Rewrite the record the loader would pick, if there is one, with what `change` answers. */
async function patchSession(
  filePath: string,
  change: (session: SessionData) => SessionData | null,
  keepMtime = false,
): Promise<void> {
  const loaded = await loadSessionWithPath(filePath);
  const next = loaded && change(loaded.session);
  if (!next) return;
  noteSessionRewritten(loaded.path);
  const before = keepMtime ? await fs.stat(loaded.path) : null;
  await atomicWrite(loaded.path, JSON.stringify(next), SESSION_FILE_WRITE);
  // The record is written; a time that can't be put back only delays the 30-day sweep.
  if (before) {
    await fs.utimes(loaded.path, before.atime, before.mtime).catch((err) => {
      console.error("[Tandem] Failed to keep the time of %s:", loaded.path, err);
    });
  }
}
