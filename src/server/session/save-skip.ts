/**
 * Whether the 60-second pass may skip rewriting a document's session.
 *
 * That pass used to rewrite every open document's session, changed or not: a
 * session is about 3.3 times the document's size, so one idle 1 MB document
 * cost about 195 MB of writes an hour (`docs/perf-gate-results.md`). It now
 * skips a document whose session on disk is provably the one this process
 * last wrote for the same Y.Doc state and the same record fields.
 *
 * Every doubt is answered by writing. Only the 60-second pass asks; every
 * other caller of `saveSession` always writes, and every write is recorded here.
 */

import fs from "node:fs/promises";
import * as Y from "yjs";
import type { SessionData } from "../../shared/types.js";

/**
 * An unchanged document is still rewritten once this old, so sessions written
 * by one run stay within a few minutes of each other: startup reopens what is
 * within 30 minutes of the newest (`documents/restore-window.ts`). Under five
 * passes, so the fifth pass after a write is the one that rewrites.
 */
export const MAX_UNWRITTEN_MS = 4.5 * 60_000;

/** Counts a Y.Doc's changes. Its identity is the pairing with one live Y.Doc. */
interface Counter {
  updates: number;
}

interface Saved {
  counter: Counter;
  updates: number;
  path: string;
  /** The record written, without the document state and the timestamp. */
  meta: string;
  seq: number;
  mtimeMs: number;
  size: number;
  writtenAt: number;
}

/**
 * By Y.Doc, never by path: Hocuspocus replaces the Y.Doc when a tab connects,
 * and a new one has no entry, so it is written.
 */
const counters = new WeakMap<Y.Doc, Counter>();
const saved = new WeakMap<Y.Doc, Saved>();
/** Writes started per session path, so a record never describes another write's file. */
const started = new Map<string, number>();

/**
 * Count this Y.Doc's changes from now on.
 *
 * `destroy` forgets the document: Hocuspocus destroys the Y.Doc when the last
 * tab leaves, which removes every `update` listener, and Tandem keeps using
 * that Y.Doc (`retireRoomDocument`). A forgotten document is written, and
 * counted afresh from that write.
 */
function counterFor(doc: Y.Doc): Counter {
  const known = counters.get(doc);
  if (known) return known;
  const counter: Counter = { updates: 0 };
  doc.on("update", () => {
    counter.updates++;
  });
  doc.on("destroy", () => {
    if (counters.get(doc) === counter) counters.delete(doc);
    if (saved.get(doc)?.counter === counter) saved.delete(doc);
  });
  counters.set(doc, counter);
  return counter;
}

/**
 * True while nothing about the Y.Doc can differ from what its `update` events
 * counted: no update waiting for a missing one (it changes the encoded state
 * and fires no event), and no transaction whose listeners are still running.
 */
function isSettled(doc: Y.Doc): boolean {
  return (
    doc.store.pendingStructs === null &&
    doc.store.pendingDs === null &&
    doc._transactionCleanups.length === 0
  );
}

function matches(doc: Y.Doc, path: string, meta: string, now: number): Saved | null {
  const record = saved.get(doc);
  if (!record) return null;
  const age = now - record.writtenAt;
  const same =
    record.counter === counters.get(doc) &&
    record.updates === record.counter.updates &&
    isSettled(doc) &&
    record.path === path &&
    record.meta === meta &&
    record.seq === started.get(path) &&
    // A clock set back makes the age negative: that is not "recent".
    age >= 0 &&
    age < MAX_UNWRITTEN_MS;
  return same ? record : null;
}

/**
 * Another writer replaced the session at `path`. The file check below would
 * usually see it, but a rewrite of the same size inside one timestamp tick of
 * the filesystem looks identical.
 */
export function noteSessionRewritten(path: string): void {
  started.set(path, (started.get(path) ?? 0) + 1);
}

/** True when the session at `path` is still the one last written for this Y.Doc and `meta`. */
async function sessionIsCurrent(doc: Y.Doc, path: string, meta: string): Promise<boolean> {
  const record = matches(doc, path, meta, Date.now());
  if (!record) return false;
  // The file too: other code deletes, moves and rewrites sessions.
  const onDisk = await fs.stat(path).catch(() => null);
  if (onDisk?.mtimeMs !== record.mtimeMs || onDisk.size !== record.size) return false;
  // Again, since the document can change while the file is read.
  return matches(doc, path, meta, Date.now()) === record;
}

/** Everything in a session record but the document state and the timestamp. */
export type SessionFields = Omit<SessionData, "ydocState" | "lastAccessed">;

export interface SessionWriteOptions {
  /** False once the document was closed or reopened under another path: nothing is written. */
  stillOpen?: () => boolean;
  /** The 60-second pass only: leave a session that is provably current. */
  skipIfUnchanged?: boolean;
}

/**
 * Write a document's session through `write`, and remember what was written.
 * Answers false when nothing was written: the document is no longer open, or
 * the caller allowed a skip and the session on disk is current.
 *
 * `fields` is called at the moment it is used, because the document can change
 * across an `await`.
 */
export async function writeSessionUnlessCurrent(
  doc: Y.Doc,
  path: string,
  fields: () => SessionFields,
  opts: SessionWriteOptions | undefined,
  write: (json: string) => Promise<void>,
): Promise<boolean> {
  const open = () => opts?.stillOpen?.() !== false;
  if (
    opts?.skipIfUnchanged &&
    open() &&
    (await sessionIsCurrent(doc, path, JSON.stringify(fields())))
  ) {
    return false;
  }

  // No await between here and `write`: the per-path queue behind it orders
  // renames by call, so call order must be snapshot order, and a close that
  // lands after this check queues its delete behind the write.
  if (!open()) return false;
  const meta = fields();
  const counter = counterFor(doc);
  const updates = counter.updates;
  const settled = isSettled(doc);
  const data: SessionData = {
    ...meta,
    ydocState: Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64"),
    lastAccessed: Date.now(),
  };
  const json = JSON.stringify(data);
  const seq = (started.get(path) ?? 0) + 1;
  started.set(path, seq);
  // The old record describes a file this write is about to replace.
  saved.delete(doc);

  await write(json);

  // Record the write, unless anything makes the file's identity doubtful: a
  // state that held pending updates, a file that is not the size just written,
  // a later write to the same path, or a Y.Doc destroyed meanwhile.
  if (!settled) return true;
  const onDisk = await fs.stat(path).catch(() => null);
  if (
    onDisk?.size === Buffer.byteLength(json) &&
    started.get(path) === seq &&
    counters.get(doc) === counter
  ) {
    saved.set(doc, {
      counter,
      updates,
      path,
      meta: JSON.stringify(meta),
      seq,
      mtimeMs: onDisk.mtimeMs,
      size: onDisk.size,
      writtenAt: Date.now(),
    });
  }
  return true;
}
