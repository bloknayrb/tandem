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
 * hide another program's edit from the next event. So a reload suspends it when
 * it starts reading and sets the new one in the swap; one that ends before its
 * swap puts the old one back. With none, every event counts as an edit.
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
/** The bases of documents being reloaded. */
const suspended = new Map<string, string>();
/** Each document's write under way, until its base is set or forgotten by something else. */
const writing = new Map<string, symbol>();

/** Hex SHA-256; text is hashed as the UTF-8 it is written as. */
export function hashVersion(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

/** The document and the file hold `hash` together from now on. */
export function setBase(id: string, hash: string): void {
  bases.set(id, hash);
  suspended.delete(id);
  writing.delete(id);
}

/**
 * Wait for `write`, which puts `content` in the file, and stand on it. Not when
 * the base was replaced or forgotten meanwhile, by a reload or a close: the
 * document then holds another text, or is gone.
 */
export async function writeAsBase(
  id: string,
  content: string | Buffer,
  write: Promise<void>,
): Promise<void> {
  const mine = Symbol();
  writing.set(id, mine);
  try {
    await write;
    if (writing.get(id) === mine) setBase(id, hashVersion(content));
  } finally {
    if (writing.get(id) === mine) writing.delete(id);
  }
}

export function forgetBase(id: string): void {
  bases.delete(id);
  suspended.delete(id);
  writing.delete(id);
}

/**
 * Forget it until a reload's swap: a file put back to the old version while the
 * new one is being parsed must not pass for the version the document stands on.
 */
export function suspendBase(id: string): void {
  const base = bases.get(id);
  forgetBase(id);
  if (base !== undefined) suspended.set(id, base);
}

/**
 * The reload ended. Without a swap the text is still the old version's, unless
 * the base was set or forgotten since (a conflict asked about, a close).
 */
export function resumeBase(id: string): void {
  const base = suspended.get(id);
  if (base !== undefined) setBase(id, base);
}

/** A session's record of it. Any other value, or none (an older session), leaves the document without. */
export function restoreBase(id: string, stored: unknown): void {
  if (typeof stored === "string" && /^[0-9a-f]{64}$/.test(stored)) setBase(id, stored);
  else forgetBase(id);
}

export function standsOn(id: string, hash: string): boolean {
  return bases.get(id) === hash;
}

/** Does it stand on some other version than `hash`? False when it has none to compare. */
export function standsOnAnother(id: string, hash: string): boolean {
  const base = bases.get(id);
  return base !== undefined && base !== hash;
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

/** Each document's watcher events whose file is still being read. */
const beingRead = new Map<string, Promise<unknown>>();

/** `readVersion` for a watcher event, or a look that may end in one. Its caller goes on before `eventsRead` does. */
export function readVersionForEvent(id: string, filePath: string): Promise<DiskVersion | null> {
  const version = readVersion(filePath);
  const all: Promise<unknown> = Promise.all([beingRead.get(id), version]).then(() => {
    if (beingRead.get(id) === all) beingRead.delete(id);
  });
  beingRead.set(id, all);
  return version;
}

/**
 * Wait until every event that has arrived is judged. Until then no conflict is
 * flagged, and a write within a second of the last save passes the modified-time
 * guard, so a save that didn't wait could overwrite it. Undefined when there is
 * none, for a caller that must not let anything in between. No longer than
 * `limitMs`, for one that needn't read the file itself: a network folder that
 * stopped answering must not hold it.
 */
export function eventsRead(id: string, limitMs?: number): Promise<void> | undefined {
  if (!beingRead.has(id)) return undefined;
  return limitMs === undefined ? untilRead(id) : within(limitMs, untilRead(id));
}

async function within(ms: number, reading: Promise<void>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([reading, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
  clearTimeout(timer);
}

async function untilRead(id: string): Promise<void> {
  // Again for one that arrived meanwhile: it is the one that gets judged (`onChange`).
  for (let reading = beingRead.get(id); reading; reading = beingRead.get(id)) await reading;
}
