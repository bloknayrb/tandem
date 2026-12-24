/**
 * Show a `.pmd`'s own comments (SPEC 2.4) in the margin, as private notes.
 *
 * The file owns them: a note here mirrors one comment and is never written
 * back, and Claude can't see it until the user sends it (ADR-027). So this
 * module writes only records that are still imported private notes and imported
 * private replies. One the user sent to Claude is left alone, and a text its
 * writer changed later comes in as a new private note, never into the sent one.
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
import { toFlatOffset } from "../../shared/positions/types.js";
import { atMapKey, sanitizeAnnotation } from "../../shared/sanitize.js";
import type { Annotation, AnnotationReply } from "../../shared/types.js";
import { generateNotificationId } from "../../shared/utils.js";
import { docHash } from "../annotations/doc-hash.js";
import { IMPORT_REPLY_BODY_CAP, nextRev } from "../annotations/schema.js";
import { getTombstones } from "../annotations/sync.js";
import { listPmdCommentsInWorker } from "../file-io/md-parse.js";
import { yDocToMdast } from "../file-io/mdast-ydoc.js";
import type { CommentPlace, FileComment, FileComments } from "../file-io/pmd/comment-list.js";
import { decodePmd } from "../file-io/pmd-adapter.js";
import { readRegularFile } from "../file-io/regular-file.js";
import { extractTextWithBreaks } from "../mcp/document-model.js";
import { pushNotification } from "../notifications.js";
import { anchoredRange, captureSnapshotFromText, refreshRange } from "../positions.js";
import { getDocument } from "../yjs/provider.js";
import { placeFinder } from "./pmd-save-spot.js";

/** Reads given up to typing before the comments come in without their places. */
const MAX_TRIES = 3;

const running = new Map<string, { again: boolean; filePath: string; done: Promise<void> }>();

/** Bring the margin in step with the file's comments, in the background. */
export function syncFileComments(id: string, filePath: string): void {
  if (path.extname(filePath).toLowerCase() !== ".pmd" || filePath.startsWith("upload://")) return;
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

async function syncOnce(id: string, filePath: string): Promise<void> {
  for (let tries = 1; ; tries++) {
    const bytes = await readRegularFile(filePath);
    const doc = getDocument(id);
    if (!bytes || !doc) return;
    const text = decodePmd(bytes);
    const has = /^%PMD:comments/m.test(text);
    if (!has && !hasImports(doc)) return;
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
    announce(id, filePath, left, listed.skipped);
    return;
  }
}

function hasImports(doc: Y.Doc): boolean {
  for (const value of doc.getMap(Y_MAP_ANNOTATIONS).values()) {
    if ((value as Annotation | undefined)?.author === "import") return true;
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
type Anchor = Pick<
  Annotation,
  "range" | "relRange" | "textSnapshot" | "textSnapshotTruncated" | "textSnapshotBreaks"
>;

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
  const file = path.basename(filePath);
  const anchors = anchorMaker(doc);
  const removed = new Map(getTombstones(docHash(filePath)).map((t) => [t.id, t.rev]));
  /** Above the record it replaces, and above its own removal if it was here before. */
  const revFor = (key: string, prev?: { rev?: number }) =>
    Math.max(nextRev(prev), (removed.get(key) ?? 0) + 1);

  const known = new Map<string, { note?: Note; sent: Annotation[] }>();
  notes.forEach((value, key) => {
    if (value?.importSource?.commentId === undefined) return;
    const a = atMapKey(
      key,
      sanitizeAnnotation(value, () => {}),
    );
    const commentId = value.importSource.commentId;
    const entry = known.get(commentId) ?? { sent: [] };
    if (isNote(a)) entry.note = a;
    else entry.sent.push(a);
    known.set(commentId, entry);
  });
  const threads = new Map<string, [string, AnnotationReply][]>();
  replies.forEach((r, key) => {
    if (r) threads.set(r.annotationId, [...(threads.get(r.annotationId) ?? []), [key, r]]);
  });

  /** The map key each comment's thread hangs on. */
  const roots = new Map<string, string>();
  let left = 0;

  const writeNote = (key: string, rec: Note) => {
    // Stamped here, so no caller can write anything but a private note.
    notes.set(key, { ...rec, id: key, author: "import", type: "note", audience: "private" });
  };

  const putNote = (c: FileComment) => {
    const key = noteKey(c);
    const { note, sent } = known.get(c.key) ?? { sent: [] };
    roots.set(c.key, key);
    // Sent to Claude as it still reads: that record is the user's own now.
    if (!note && sent.some((a) => a.id === key)) return;
    const place = placed ? c.place : undefined;
    if (!note) {
      writeNote(key, {
        ...anchors.make(place),
        id: key,
        author: "import",
        type: "note",
        audience: "private",
        content: c.text || "Highlighted",
        status: "pending",
        timestamp: timeOf(c.date),
        importSource: { author: c.by, file, commentId: c.key },
        rev: revFor(key),
      });
      return;
    }
    const next = { ...note };
    let changed = note.id !== key;
    if (changed) next.content = c.text || "Highlighted";
    if (note.importSource?.author !== c.by || note.importSource.file !== file) {
      next.importSource = { author: c.by, file, commentId: c.key };
      changed = true;
    }
    // Closed because its text was deleted here, not by the user: the file still has it.
    if (note.status === "dismissed" && note.dismissReason === "text-deleted") {
      next.status = "pending";
      delete next.dismissReason;
      changed = true;
    }
    const anchor = anchors.update(note, place);
    if (!changed && !anchor) return;
    if (anchor) {
      for (const f of ANCHOR_FIELDS) delete next[f];
      Object.assign(next, anchor);
    }
    writeNote(key, { ...next, rev: revFor(key, note) });
    if (note.id === key) return;
    notes.delete(note.id);
    for (const [rkey, r] of threads.get(note.id) ?? []) {
      replies.set(rkey, { ...r, annotationId: key, rev: nextRev(r) });
    }
  };

  const putReply = (c: FileComment, root: string) => {
    const key = replyKey(c);
    const old = replies.get(key);
    if (old && old.annotationId === root) return;
    replies.set(key, {
      id: key,
      annotationId: root,
      author: "import",
      private: true,
      text: c.text.slice(0, IMPORT_REPLY_BODY_CAP),
      timestamp: old?.timestamp ?? timeOf(c.date),
      importAuthor: c.by,
      rev: revFor(key, old),
    });
  };

  // `withReload`: the durable store keeps these writes, and no event of them
  // reaches Claude.
  withReload(doc, () => {
    for (const c of comments) if (c.root === undefined) putNote(c);
    const wanted = new Set<string>();
    for (const c of comments) {
      const root = c.root === undefined ? undefined : roots.get(c.root);
      if (root === undefined) continue;
      wanted.add(replyKey(c));
      putReply(c, root);
    }
    // Past the caps the list isn't the whole file, so nothing is known to be gone.
    if (skipped > 0) return;
    replies.forEach((r, key) => {
      if (r?.author === "import" && !wanted.has(key)) replies.delete(key);
    });
    for (const [commentId, { note }] of known) {
      if (!note || roots.has(commentId) || note.status !== "pending") continue;
      // One with the user's own words under it stays.
      if (threads.get(note.id)?.some(([, r]) => r.author !== "import")) continue;
      notes.delete(note.id);
      left++;
    }
  });
  return { left };
}

function timeOf(date: string | undefined): number {
  // A day with no time is midday here: read as UTC midnight it could show the day before.
  const t = Date.parse(date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? `${date}T12:00` : (date ?? ""));
  return Number.isFinite(t) && t >= 0 ? t : Date.now();
}

const ANCHOR_FIELDS = [
  "range",
  "relRange",
  "textSnapshot",
  "textSnapshotTruncated",
  "textSnapshotBreaks",
] as const satisfies readonly (keyof Anchor)[];

/** Turns places into anchors, reading the document once for all of them. */
function anchorMaker(doc: Y.Doc) {
  const find = placeFinder(doc);
  const { text, breaks } = extractTextWithBreaks(doc);

  const at = (from: number, to: number): Anchor | undefined => {
    const r = anchoredRange(doc, toFlatOffset(from), toFlatOffset(to), undefined, {
      allowEmpty: true,
      surrogates: "ignore",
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
  const make = (place: CommentPlace | undefined): Anchor => {
    const found = place && find(place);
    return (found && at(found.from, found.to)) ?? whole();
  };

  return {
    make,
    /** The note's new anchor, or undefined to leave the one it has. */
    update(note: Annotation, place: CommentPlace | undefined): Anchor | undefined {
      const now = refreshRange(note, doc, undefined, () => text);
      const live = now.kind !== "degraded" && now.kind !== "failed";
      const { from, to } = now.annotation.range;
      const found = place && find(place);
      if (!live) return make(place);
      if (!found) return undefined;
      const inside = from < to && from >= found.from && to <= found.to;
      // The file names only the block, or a changed text hid the passage: the
      // place this note already has inside it is the better one.
      if (found.exact ? from === found.from && to === found.to : inside) return undefined;
      return at(found.from, found.to);
    },
  };
}
