/**
 * The 30-day sweep of the sessions folder, and the markers that hold it back
 * from unsaved edits the user has not been told about (#2619).
 */

import fs from "fs/promises";
import path from "path";
import { SESSION_MAX_AGE } from "../../shared/constants.js";
import { isUploadPath } from "../../shared/paths.js";
import type { SessionData } from "../../shared/types.js";
import { rejectUnsafeWindowsPrefix } from "../../shared/windows-path-safety.js";
import { atomicWrite } from "../file-io/index.js";
import { PRIVATE_FILE_MODE } from "../file-io/private-dir.js";
import { SESSION_DIR } from "../platform.js";
import {
  holdsUnsavedWork,
  isDocumentSessionFile,
  mtimeOf,
  sessionNamesNewestFirst,
} from "./manager.js";
import { noteSessionRewritten } from "./save-skip.js";
import { holdsOpenScratchpad } from "./scratchpad-file.js";

/**
 * Suffix of the marker written beside a session file once the user has been
 * told that its unsaved edits are stranded (`documents/stranded-edits.ts`,
 * #2619). Not `.json`, so no session listing sees it.
 */
const TOLD_SUFFIX = ".told";

/**
 * When the user was told about the edits this session file holds NOW, or null.
 * A session saved again since then holds newer edits, so its older marker
 * says nothing about them.
 */
async function toldAt(sessionPath: string): Promise<number | null> {
  const [session, told] = await Promise.all([
    mtimeOf(sessionPath),
    mtimeOf(sessionPath + TOLD_SUFFIX),
  ]);
  return session !== null && told !== null && told >= session ? told : null;
}

export async function wasToldOfStrandedEdits(sessionPath: string): Promise<boolean> {
  return (await toldAt(sessionPath)) !== null;
}

/**
 * Record that the user was told about the edits `sessionPath` held when it was
 * last written at `heldSince`. Nothing is recorded if it was written again
 * since: a notice can wait hours for a window, and newer edits are news.
 * `filePath`'s other session file (#1750), if any, is the older one, so it is
 * marked too: nothing would ever announce it, and it would never expire.
 */
export async function markToldOfStrandedEdits(
  filePath: string,
  sessionPath: string,
  heldSince: number | null,
): Promise<void> {
  if ((await mtimeOf(sessionPath)) !== heldSince) return;
  for (const name of await sessionNamesNewestFirst(filePath)) {
    await atomicWrite(name + TOLD_SUFFIX, "", { maxMode: PRIVATE_FILE_MODE });
  }
}

/**
 * True for an expired session file whose unsaved edits the user was not told
 * about, or was told about under 30 days ago (#2619). Only for a session the
 * boot restore lists, since that is where the telling starts: one it skips (an
 * upload, an unsafe path) or cannot parse would otherwise stay forever.
 */
async function owesUserNews(file: string, now: number): Promise<boolean> {
  if (!isDocumentSessionFile(file)) return false;
  const sessionPath = path.join(SESSION_DIR, file);
  const told = await toldAt(sessionPath);
  if (told !== null) return now - told <= SESSION_MAX_AGE;
  let session: SessionData | null;
  try {
    session = JSON.parse(await fs.readFile(sessionPath, "utf-8")) as SessionData | null;
  } catch (err) {
    // Unreadable right now is not the same as holding nothing.
    return !(err instanceof SyntaxError);
  }
  if (typeof session?.filePath !== "string" || !holdsUnsavedWork(session)) return false;
  if (isUploadPath(session.filePath)) return false;
  return rejectUnsafeWindowsPrefix(session.filePath) === null;
}

/**
 * Delete sessions older than 30 days, except where `owesUserNews`, and except
 * an open scratchpad's: it is the only copy (#2361).
 */
export async function cleanupSessions(): Promise<number> {
  let cleaned = 0;
  let files: string[];
  try {
    files = await fs.readdir(SESSION_DIR);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
    console.error("[Tandem] Failed to read session directory:", err);
    return 0;
  }

  const now = Date.now();
  // Markers last: a session is judged by its marker before that can go.
  files.sort((a, b) => Number(a.endsWith(TOLD_SUFFIX)) - Number(b.endsWith(TOLD_SUFFIX)));
  for (const file of files) {
    try {
      const filePath = path.join(SESSION_DIR, file);
      const stat = await fs.stat(filePath);
      // `closed/` is a folder here, with a sweep of its own.
      if (!stat.isFile() || now - stat.mtimeMs <= SESSION_MAX_AGE) continue;
      if ((await owesUserNews(file, now)) || (await holdsOpenScratchpad(filePath))) continue;
      noteSessionRewritten(filePath);
      await fs.unlink(filePath);
      cleaned++;
    } catch (err) {
      console.error(`[Tandem] cleanupSessions: failed to process ${file}:`, err);
    }
  }
  return cleaned;
}
