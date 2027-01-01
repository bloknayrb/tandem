/**
 * The version of its file each open document stands on: the bytes its text was
 * last read from or written as, or the ones a conflict has asked the user about.
 *
 * `fs.watch` reports more than edits: setting or clearing Read-only, a mode, a
 * sync program's flags. Such an event leaves the file holding exactly these
 * bytes, and the watcher (`watcher.ts`) then has nothing to tell the user.
 *
 * Set only where the document and the bytes are known to belong together, and
 * NEVER from a look at the disk: a version that was seen but not loaded would
 * hide another program's edit from the next event. So a reload forgets it when
 * it starts reading and sets it again in the swap; one that fails, or that is
 * refused, leaves none. With none, every event counts as an edit.
 *
 * By document id, not path: two open documents can share a path (Save As onto
 * an open file), and each stands on its own version. A session carries it over
 * a restart (`session/manager.ts`). It is never derived on reopen: the disk may
 * have moved on, and a session's `sourceFileMtime`, read at save time, doesn't
 * prove otherwise.
 */

import { createHash } from "node:crypto";
import fs from "fs/promises";
import type * as Y from "yjs";
import { Y_MAP_DOCUMENT_META } from "../../shared/constants.js";
import { readWithin } from "../file-io/regular-file.js";

const bases = new Map<string, string>();

/** Hex SHA-256; text is hashed as the UTF-8 it is written as. */
export function hashVersion(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

/** The document and the file hold `hash` together from now on. */
export function setBase(id: string, hash: string): void {
  bases.set(id, hash);
}

export function forgetBase(id: string): void {
  bases.delete(id);
}

/** A session's record of it. Any other value, or none (an older session), leaves the document without. */
export function restoreBase(id: string, stored: unknown): void {
  if (typeof stored === "string" && /^[0-9a-f]{64}$/.test(stored)) bases.set(id, stored);
  else bases.delete(id);
}

export function standsOn(id: string, hash: string): boolean {
  return bases.get(id) === hash;
}

/**
 * For a session write, which has the Y.Doc and no id. A client can write this
 * map, so the id may be a lie: the session then holds another document's hash,
 * which matches nothing on disk and only makes the next event count.
 */
export function baseOf(doc: Y.Doc): string | undefined {
  const id = doc.getMap(Y_MAP_DOCUMENT_META).get("documentId");
  return typeof id === "string" ? bases.get(id) : undefined;
}

export interface DiskVersion {
  hash: string;
  mtimeMs: number;
}

/** What the file holds now, or null when it can't be read, is too large to open, or changed meanwhile. */
export async function readVersion(filePath: string): Promise<DiskVersion | null> {
  try {
    // Safe FS sink (CodeQL js/path-injection): the watched path, which is the
    // registry's server-managed `filePath`. Dismiss per #1042.
    const read = await readWithin<never>(filePath, () => null);
    if (read === "too-large") return null;
    const { mtimeMs } = read.stat;
    const unchanged = (await fs.stat(filePath)).mtimeMs === mtimeMs;
    return unchanged ? { hash: hashVersion(read.bytes), mtimeMs } : null;
  } catch {
    return null;
  }
}
