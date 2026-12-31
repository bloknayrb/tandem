/**
 * Show a `.pmd`'s own comments (SPEC 2.4) in the margin, as private notes.
 *
 * The file owns them: a note here mirrors one comment and is never written
 * back, and Claude can't see it until the user sends it (ADR-027). So this
 * module writes only records that are still imported private notes and imported
 * private replies. One the user sent to Claude is left alone, and a text its
 * writer changed later comes in as a new private note, never into the sent one.
 * One the user removed stays out until its text changes: a tombstone on a
 * note's key is always someone's choice, because this module drops its own.
 *
 * What Tandem wrote into the file itself (`pmd-comments-out.ts`) is skipped,
 * and someone's answer to it joins that comment's thread, as private as the rest.
 *
 * `importSource.commentId` says which comment a note is; the map key also
 * covers the text, so a changed text shows without any bookkeeping of ours.
 *
 * It runs in the background after an open, a reload and a save: a comment that
 * can't be shown must never hold up or fail one of those. No text or name from
 * the file goes into a log or a notice, which Claude can read.
 */
import { createHash } from "node:crypto";
import path from "node:path";
import type * as Y from "yjs";
import {
  IMPORT_ANNOTATION_ID_PREFIX,
  Y_MAP_ANNOTATION_REPLIES,
  Y_MAP_ANNOTATIONS,
} from "../../shared/constants.js";
import { withReload } from "../../shared/origins.js";
import { isPmdPath } from "../../shared/pmd/path.js";
import { toFlatOffset } from "../../shared/positions/types.js";
import { atMapKey, sanitizeAnnotation } from "../../shared/sanitize.js";
import type { Annotation, AnnotationReply } from "../../shared/types.js";
import { generateNotificationId } from "../../shared/utils.js";
import { ANCHOR } from "../annotations/arbiter-merge.js";
import { docHash } from "../annotations/doc-hash.js";
import { commentChoice, forgetCommentIds } from "../annotations/pmd-comment-store.js";
import { IMPORT_REPLY_BODY_CAP, nextRev } from "../annotations/schema.js";
import { forgetTombstones, getTombstones } from "../annotations/sync.js";
import { isEnvelopeUnread } from "../annotations/unread-envelope.js";
import { listPmdCommentsInWorker } from "../file-io/md-parse.js";
import { yDocToMdast } from "../file-io/mdast-ydoc.js";
import type { FileComment, FileComments } from "../file-io/pmd/comment-list.js";
import type { TreePlace } from "../file-io/pmd/save-error.js";
import { decodePmd } from "../file-io/pmd-adapter.js";
import { readRegularFile } from "../file-io/regular-file.js";
import { extractTextWithBreaks } from "../mcp/document-model.js";
import { pushNotification } from "../notifications.js";
import { anchoredRange, captureSnapshotFromText, rangeReader } from "../positions.js";
import { getDocument } from "../yjs/provider.js";
import { mirrorCommentChoice } from "./pmd-comment-choice.js";
import { ownCommentKeys } from "./pmd-comments-out.js";
import { placeFinder } from "./pmd-save-spot.js";

/** Reads given up to typing before the comments come in without their places. */
const MAX_TRIES = 3;

/**
 * Per document, the place each margin note was guessed at and kept from. A
 * save writes that guess into the file as a real `at`, and the read after it
 * must not take as the file's word what was only the note's own guess.
 */
const keptFrom = new WeakMap<Y.Doc, Map<string, string>>();

/** How many comments each open document's user was told can't be shown. */
const toldSkipped = new WeakMap<Y.Doc, number>();

const running = new Map<string, { again: boolean; filePath: string; done: Promise<void> }>();

/** Bring the margin in step with the file's comments, in the background. */
export function syncFileComments(id: string, filePath: string): void {
  if (!isPmdPath(filePath) || filePath.startsWith("upload://")) return;
  // Which comments are ours, or were removed, is only known beside the saved ones.
  if (isEnvelopeUnread(docHash(filePath))) return;
  const now = running.get(id);
  if (now) {
    now.again = true;
    now.filePath = filePath;
    return;
  }
  const job = { again: true, filePath, done: Promise.resolve() };
  running.set(id, job);
  job.done = (async () => {
    while (job.again) {
      job.again = false;
      await syncOnce(id, job.filePath).catch((err) => {
        console.error("[pmd-comments] could not read the comments of %s:", id, errorName(err));
      });
    }
    running.delete(id);
  })();
}

/** Resolves once no sync of this document is running (tests). */
export async function fileCommentsSettled(id: string): Promise<void> {
  await running.get(id)?.done;
}

/** A parser's message can quote the file, so only what kind of error it was. */
function errorName(err: unknown): string {
  return err instanceof Error ? ((err as NodeJS.ErrnoException).code ?? err.name) : "unknown";
}

/** The documents whose noted ids have been held against their records, once each. */
const checked = new WeakSet<Y.Doc>();

/**
 * The ids Tandem noted for this file mean something only beside the records
 * they are of. Those are lost when nothing at all is known here, not even a
 * deletion: then the comments are the file's own, and none is taken out.
 */
async function checkWritten(doc: Y.Doc, filePath: string): Promise<void> {
  if (checked.has(doc)) return;
  checked.add(doc);
  const ids = commentChoice(filePath)?.ids ?? [];
  if (ids.length === 0 || getTombstones(docHash(filePath)).length > 0) return;
  const here = ownCommentKeys(doc);
  if (!ids.some((id) => here.has(id))) await forgetCommentIds(filePath);
}

async function readStored(id: string, filePath: string): Promise<void> {
  const doc = getDocument(id);
  if (!doc) return;
  await checkWritten(doc, filePath).catch(() => {
    console.error("[pmd-comments] could not update the ids noted for a file.");
  });
  mirrorCommentChoice(doc, filePath);
}

async function syncOnce(id: string, filePath: string): Promise<void> {
  await readStored(id, filePath);
  for (let tries = 1; ; tries++) {
    const bytes = await readRegularFile(filePath);
    const doc = getDocument(id);
    // One being written is looked at again by the watcher's next change.
    if (!Buffer.isBuffer(bytes) || !doc) return;
    const text = decodePmd(bytes);
    const has = /^%PMD:comments/m.test(text);
    // No body either: caught half written. Its notes stay for the next look.
    if (!has && (!hasImports(doc) || !/^%PMD:body/m.test(text))) return;
    const edited = has ? JSON.stringify(yDocToMdast(doc)) : "";
    const listed: FileComments = has
      ? JSON.parse(await listPmdCommentsInWorker(text, edited))
      : { comments: [], skipped: 0 };
    // The places are of the tree the worker was given: typed in or replaced
    // since, the document needs another look.
    if (getDocument(id) !== doc) continue;
    const same = !has || JSON.stringify(yDocToMdast(doc)) === edited;
    if (!same && tries < MAX_TRIES) continue;
    const { left } = importComments(doc, filePath, listed, same);
    // Said when the count changes, not at every save.
    const told = toldSkipped.get(doc) ?? 0;
    toldSkipped.set(doc, listed.skipped);
    announce(id, filePath, left, listed.skipped === told ? 0 : listed.skipped);
    return;
  }
}

function hasImports(doc: Y.Doc): boolean {
  let found = false;
  // Judged as every reader sees a record: sanitized (a legacy shape normalized), keyed by its map key.
  doc.getMap<Annotation>(Y_MAP_ANNOTATIONS).forEach((value, key) => {
    if (found || !value) return;
    found =
      atMapKey(
        key,
        sanitizeAnnotation(value, () => {}),
      ).author === "import";
  });
  if (found) return true;
  // Replies have no sanitizer; `author` is read as stored, as `sortComments` does.
  for (const value of doc.getMap(Y_MAP_ANNOTATION_REPLIES).values()) {
    if ((value as AnnotationReply | undefined)?.author === "import") return true;
  }
  return false;
}

function announce(id: string, filePath: string, left: number, skipped: number): void {
  const name = path.basename(filePath);
  const parts: string[] = [];
  if (left > 0) {
    parts.push(
      left === 1
        ? `1 comment is no longer in ${name}, so its note was taken out of the margin.`
        : `${left} comments are no longer in ${name}, so their notes were taken out of the margin.`,
    );
  }
  if (skipped > 0) {
    parts.push(
      `${skipped} of the comments in ${name} can't be shown in the margin. The file still has ${skipped === 1 ? "it" : "them"}.`,
    );
  }
  if (parts.length === 0) return;
  pushNotification({
    id: generateNotificationId(),
    type: "general-error",
    severity: "info",
    message: parts.join(" "),
    documentId: id,
    dedupKey: `pmd-comments:${id}`,
    timestamp: Date.now(),
  });
}

const hash12 = (...parts: string[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 12);
const noteKey = (c: FileComment) => `${IMPORT_ANNOTATION_ID_PREFIX}${hash12(c.key, c.text)}`;
const replyKey = (c: FileComment) => `${IMPORT_ANNOTATION_ID_PREFIX}reply-${hash12(c.key, c.text)}`;

type Note = Extract<Annotation, { type: "note" }>;
const isNote = (a: Annotation): a is Note => a.author === "import" && a.type === "note";

/** The fields a place gives a note; `relRange` and the snapshot's are absent when they don't hold. */
type Anchor = Pick<Annotation, (typeof ANCHOR)[number]>;

/** What the margin holds of one comment of the file. */
interface Known {
  notes: Note[];
  /** Records made from it that are the user's own now, sent to Claude. */
  sent: Annotation[];
}

/**
 * Write the file's comments into the document's maps. `placed`: their places
 * are of the document as it is now. Returns how many notes left with their
 * comment.
 */
export function importComments(
  doc: Y.Doc,
  filePath: string,
  { comments, skipped }: FileComments,
  placed: boolean,
): { left: number } {
  const notes = doc.getMap<Annotation>(Y_MAP_ANNOTATIONS);
  const replies = doc.getMap<AnnotationReply>(Y_MAP_ANNOTATION_REPLIES);
  /** A record as every reader sees it: sanitized, keyed by its map key. */
  const noteAt = (key: string): Annotation | undefined => {
    const value = notes.get(key);
    return value
      ? atMapKey(
          key,
          sanitizeAnnotation(value, () => {}),
        )
      : undefined;
  };
  const file = path.basename(filePath);
  const anchors = anchorMaker(doc);
  const hash = docHash(filePath);
  const removed = new Map(getTombstones(hash).map((t) => [t.id, t.rev]));

  const known = new Map<string, Known>();
  notes.forEach((value, key) => {
    if (!value) return;
    const a = atMapKey(
      key,
      sanitizeAnnotation(value, () => {}),
    );
    const commentId = a.importSource?.commentId;
    if (commentId === undefined) return;
    const entry = getOrAdd(known, commentId, () => ({ notes: [], sent: [] }));
    if (isNote(a)) entry.notes.push(a);
    else entry.sent.push(a);
  });
  const threads = new Map<string, [string, AnnotationReply][]>();
  replies.forEach((r, key) => {
    if (r) getOrAdd(threads, r.annotationId, () => []).push([key, r]);
  });
  /** One the user hid, or put their own words under, stays. */
  const untouched = (note: Note) =>
    note.status === "pending" && !threads.get(note.id)?.some(([, r]) => r.author !== "import");

  /** What was written into the file from here, by its id there. */
  const ours = ownCommentKeys(doc);
  const written = new Set(commentChoice(filePath)?.ids);
  const isOurs = (c: FileComment) => ours.has(c.key) || written.has(c.key);
  /** The map key each comment's thread hangs on. */
  const roots = new Map<string, string>();
  for (const [id, key] of ours) if (notes.has(key)) roots.set(id, key);
  const dropped: string[] = [];
  const drop = (key: string) => {
    notes.delete(key);
    dropped.push(key);
  };

  const mirrorNote = (key: string, rec: Omit<Note, "id" | "author" | "type" | "audience">) => {
    const there = noteAt(key);
    if (there && !isNote(there)) return;
    // Stamped here, so no caller can write anything but a private note.
    notes.set(key, { ...rec, id: key, type: "note", audience: "private", author: "import" });
  };

  const mirrorReply = (key: string, rec: Omit<AnnotationReply, "id" | "author" | "private">) => {
    replies.set(key, { ...rec, id: key, private: true, author: "import" });
  };

  /** Bring a note already in the margin in step with its comment. */
  const updateNote = (key: string, note: Note, c: FileComment, place?: TreePlace) => {
    const next: Note = { ...note, ...contentOf(c, file) };
    // Closed because its text was deleted here, not by the user: the file still has it.
    if (note.status === "dismissed" && note.dismissReason === "text-deleted") {
      next.status = "pending";
      delete next.dismissReason;
    }
    const anchor = anchors.update(note, place, place && c.guessed);
    if (anchor) {
      for (const f of ANCHOR) delete next[f];
      Object.assign(next, anchor);
    }
    const same =
      note.id === key &&
      !anchor &&
      note.status === next.status &&
      note.importSource?.author === c.writer &&
      note.importSource.file === file;
    if (same) return;
    mirrorNote(key, { ...next, rev: nextRev(note) });
    if (note.id === key) return;
    drop(note.id);
    for (const [rkey, r] of threads.get(note.id) ?? []) {
      replies.set(rkey, { ...r, annotationId: key, rev: nextRev(r) });
    }
  };

  const putNote = (c: FileComment) => {
    const key = noteKey(c);
    const { notes: own, sent } = known.get(c.key) ?? { notes: [], sent: [] };
    // One note for each comment: the one with this text, else one the user has
    // a stake in. None beside a sent one that still reads the same, and none
    // when the user removed this very text.
    const isSent = sent.some((a) => a.id === key);
    const current = own.find((n) => n.id === key);
    const out = isSent || (!current && removed.has(key));
    const note = out ? undefined : (current ?? own.find((n) => !untouched(n)) ?? own[0]);
    for (const n of own) if (n !== note && untouched(n)) drop(n.id);
    if (isSent || !out) roots.set(c.key, key);
    if (out) return;
    const place = placed ? c.place : undefined;
    if (note) updateNote(key, note, c, place);
    else {
      mirrorNote(key, {
        ...anchors.make(place),
        ...contentOf(c, file),
        status: "pending",
        timestamp: timeOf(c.date),
        rev: nextRev(),
      });
    }
  };

  const putReply = (c: FileComment, root: string) => {
    const key = replyKey(c);
    const old = replies.get(key);
    // It stays in the thread it is in, also when that one was sent to Claude
    // and the comment's new text has a note of its own.
    const parent = old && noteAt(old.annotationId);
    if (parent && (old.annotationId === root || parent.importSource?.commentId === c.root)) return;
    mirrorReply(key, {
      annotationId: root,
      text: c.text.slice(0, IMPORT_REPLY_BODY_CAP),
      timestamp: old?.timestamp ?? timeOf(c.date),
      importAuthor: c.writer,
      // Above its own removal too, if it was here before.
      rev: Math.max(nextRev(old), (removed.get(key) ?? 0) + 1),
    });
  };

  /** Take out what the file no longer has. Returns how many comments that was. */
  const clearGone = (wanted: Set<string>): number => {
    const inFile = new Set(comments.map((c) => c.key));
    let left = 0;
    for (const [commentId, { notes: own }] of known) {
      if (inFile.has(commentId)) continue;
      const gone = own.filter(untouched);
      for (const n of gone) drop(n.id);
      if (gone.length > 0) left++;
    }
    replies.forEach((r, key) => {
      if (r?.author !== "import" || wanted.has(key)) return;
      // Under a comment that left the file but stays here, its answers stay too.
      const parent = noteAt(r.annotationId)?.importSource?.commentId;
      if (parent === undefined || inFile.has(parent)) replies.delete(key);
    });
    return left;
  };

  let left = 0;
  // `withReload`: the durable store keeps these writes, and no event of them
  // reaches Claude.
  withReload(doc, () => {
    for (const c of comments) if (c.root === undefined && !isOurs(c)) putNote(c);
    const wanted = new Set<string>();
    for (const c of comments) {
      const root = c.root === undefined ? undefined : roots.get(c.root);
      if (root === undefined || isOurs(c)) continue;
      wanted.add(replyKey(c));
      putReply(c, root);
    }
    // Past the caps the list isn't the whole file, so nothing is known to be gone.
    if (skipped === 0) left = clearGone(wanted);
  });
  forgetTombstones(hash, dropped);
  return { left };
}

function getOrAdd<K, V>(map: Map<K, V>, key: K, make: () => V): V {
  let value = map.get(key);
  if (value === undefined) {
    value = make();
    map.set(key, value);
  }
  return value;
}

const contentOf = (c: FileComment, file: string) => ({
  content: c.text || "Highlighted",
  importSource: { author: c.writer, file, commentId: c.key },
});

function timeOf(date: string | undefined): number {
  // A day with no time is midday here: read as UTC midnight it could show the day before.
  const t = Date.parse(date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? `${date}T12:00` : (date ?? ""));
  return Number.isFinite(t) && t >= 0 ? t : Date.now();
}

/** Turns places into anchors, reading the document once for all of them. */
function anchorMaker(doc: Y.Doc) {
  const { text, breaks } = extractTextWithBreaks(doc);
  const find = placeFinder(doc, text);
  const read = rangeReader(doc, text);

  const at = (from: number, to: number): Anchor | undefined => {
    const r = anchoredRange(doc, toFlatOffset(from), toFlatOffset(to), undefined, {
      allowEmpty: true,
      text,
      textTag: "pmd-comments",
    });
    if (!r.ok) return undefined;
    const rel = r.fullyAnchored ? { relRange: r.relRange } : {};
    if (from === to) return { range: r.range, ...rel };
    const snap = captureSnapshotFromText(text, breaks, from, to);
    return {
      range: r.range,
      ...rel,
      textSnapshot: snap.text,
      ...(snap.truncated ? { textSnapshotTruncated: true } : {}),
      ...(snap.breaks.length > 0 ? { textSnapshotBreaks: snap.breaks } : {}),
    };
  };

  /** A comment on the whole document: a point before its first text, with no snapshot. */
  const whole = (): Anchor => {
    const first = find.first();
    return at(first, first) ?? { range: { from: toFlatOffset(0), to: toFlatOffset(0) } };
  };
  const make = (place: TreePlace | undefined): Anchor => {
    const found = place && find(place);
    return (found && at(found.from, found.to)) ?? whole();
  };

  return {
    make,
    /** The note's new anchor, or undefined to leave the one it has. */
    update(
      note: Annotation,
      place: TreePlace | undefined,
      guessed?: FileComment["guessed"],
    ): Anchor | undefined {
      const now = read(note);
      // Re-made where the file says, as a new note would be.
      if (now.kind === "degraded" || now.kind === "failed") return make(place);
      // A guess from a stale `at` never moves a note that has a place of its
      // own, nor does the same place once a save has written it into the file.
      if (keepsGuess(doc, note.id, place, guessed)) return undefined;
      const { from, to } = now.annotation.range;
      const found = place && find(place);
      if (!found) return undefined;
      const inside = from < to && from >= found.from && to <= found.to;
      // The file names only the block, or a changed text hid the passage: the
      // place this note already has inside it is the better one.
      if (!found.exact && inside) return undefined;
      if (from === found.from && to === found.to) return undefined;
      return at(found.from, found.to);
    },
  };
}

/** Does the note stay put: `place` a guess, or the guess a save wrote back? */
function keepsGuess(doc: Y.Doc, id: string, place?: TreePlace, guessed?: string): boolean {
  let was = keptFrom.get(doc);
  if (!was) keptFrom.set(doc, (was = new Map()));
  const key = place && JSON.stringify(place);
  if (guessed && key) {
    was.set(id, key);
    return true;
  }
  if (key !== undefined && was.get(id) === key) return true;
  was.delete(id);
  return false;
}
