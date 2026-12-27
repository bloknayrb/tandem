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
 *
 * What a reader of sessions sees differently: the `lastAccessed` of a document
 * that sits open and untouched is up to `MAX_UNWRITTEN_MS` old, where it used
 * to be under a minute. Recent sessions shows and sorts by it, and a restore
 * with no stored tab order uses it.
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

interface Saved {
  updates: number;
  /** The record written, its path included, without the document state and the timestamp. */
  meta: string;
  seq: number;
  mtimeMs: number;
  size: number;
  writtenAt: number;
}

/** One live Y.Doc's change count, and the last session written from it. */
interface Track {
  updates: number;
  saved: Saved | null;
}

/**
 * By Y.Doc, never by path: Hocuspocus replaces the Y.Doc when a tab connects,
 * and a new one has no entry, so it is written.
 */
const tracks = new WeakMap<Y.Doc, Track>();
/**
 * The newest write started at each session path, so a record never describes
 * another write's file. The numbers come from one counter and never repeat, so
 * forgetting a path cannot make an old record match a later write.
 */
const started = new Map<string, number>();
let writes = 0;

/**
 * Count this Y.Doc's changes from now on.
 *
 * Every change counts, the selection a tab mirrors into the document
 * included: a document someone is reading is written like one being edited,
 * and only a document nobody touches is skipped. Counting less would mean
 * deciding which changes a restore can do without.
 *
 * `destroy` forgets the document: Hocuspocus destroys the Y.Doc when the last
 * tab leaves, which removes every `update` listener, and Tandem keeps using
 * that Y.Doc (`retireRoomDocument`). A forgotten document is written, and
 * counted afresh from that write.
 */
function trackOf(doc: Y.Doc): Track {
  const known = tracks.get(doc);
  if (known) return known;
  const track: Track = { updates: 0, saved: null };
  doc.on("update", () => {
    track.updates++;
  });
  doc.on("destroy", () => {
    tracks.delete(doc);
  });
  tracks.set(doc, track);
  return track;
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
  const track = tracks.get(doc);
  const record = track?.saved;
  if (!track || !record) return null;
  const age = now - record.writtenAt;
  const same =
    record.updates === track.updates &&
    isSettled(doc) &&
    record.meta === meta &&
    record.seq === started.get(path) &&
    // A clock set back makes the age negative: that is not "recent".
    age >= 0 &&
    age < MAX_UNWRITTEN_MS;
  return same ? record : null;
}

/**
 * Another writer is replacing, renaming away or deleting the session at each
 * path: call this before that write is queued. The file check below would
 * usually see it, but a rewrite of the same size inside one timestamp tick of
 * the filesystem looks identical, and a delete still in its queue has not
 * happened yet. Every other writer in `session/` calls it: the delete, the
 * stamp refresh, the move to another name and its path restamp, the
 * quarantine, the 30-day sweep.
 *
 * It forgets the path, and a record that names a forgotten path matches
 * nothing, so the next pass writes. The map therefore holds only paths whose
 * last writer was `saveSession`.
 */
export function noteSessionRewritten(...paths: string[]): void {
  for (const path of paths) started.delete(path);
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
 * `fields` is called at the moment it is used, because what it reads from the
 * document can change across an `await`. What the caller read before calling
 * (dirty, a pending conflict, the source file's time) is the caller's snapshot,
 * as it always was: a change there shows as different fields on the next pass.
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
  const record = fields();
  const meta = JSON.stringify(record);
  const track = trackOf(doc);
  const updates = track.updates;
  const settled = isSettled(doc);
  // The stamp restore reads. The cap is measured from it, not from when the
  // write finished, so a slow write cannot let a stored stamp grow older than the cap.
  const stamped = Date.now();
  const data: SessionData = {
    ...record,
    ydocState: Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64"),
    lastAccessed: stamped,
  };
  const json = JSON.stringify(data);
  const size = Buffer.byteLength(json);
  const seq = ++writes;
  started.set(path, seq);

  await write(json);

  // Record the write, unless the state held pending updates: dropping them
  // changes the state again with no event (`dropPendingUpdates`). What is recorded
  // is what was written (its size, its place in the path's sequence), with the
  // time the file now shows: if another writer got there first, the size or
  // the sequence gives it away at the next pass. A Y.Doc destroyed meanwhile
  // is no longer in `tracks`, so this record is never read.
  if (!settled) return true;
  const onDisk = await fs.stat(path).catch(() => null);
  if (onDisk) {
    track.saved = { updates, meta, seq, mtimeMs: onDisk.mtimeMs, size, writtenAt: stamped };
  }
  return true;
}
