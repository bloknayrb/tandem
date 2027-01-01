/**
 * The `.pmd` branch of `saveDocumentToDisk`: merge the edited body into the
 * Portable Markdown file on disk and write the result.
 *
 * A `.pmd`'s bytes cannot come from the Y.Doc alone (it holds the body only),
 * so this is the one save that reads the file before writing it, and the
 * merge (`savePmd`, about twenty parses) runs in the parse worker because a
 * stranger's file sets its cost. That await is what makes the order below a
 * contract, read it before moving a line:
 *
 *  1. The edited tree is taken synchronously, right after the caller's
 *     `snapshotDirtyVersion`, so typing during the worker run keeps the
 *     document dirty (`markCleanIfUnchanged`).
 *  2. The disk bytes are read through one handle: regular file, size checked
 *     before reading (a FIFO or a symlink to a device must not hang the save
 *     lock or fill the heap), then decoded as strict UTF-8, so replacement
 *     characters are never written into the sections the save keeps.
 *     A layout the file had recorded is made again here too (`keepLayout`),
 *     so the checks below also cover the time that takes.
 *  3. After the workers, the file is read again BY PATH (a handle would miss
 *     an editor's atomic-rename save) and compared byte for byte, before the
 *     pre-overwrite snapshot, so a refusal leaves that once-per-run snapshot
 *     for the external version that is actually at risk.
 *  4. After the snapshot, with no await before the write: the conflict flag,
 *     the content generation, the reload guard, the Y.Doc and registry
 *     identities, and a stat by path must all be as they were. Any change
 *     refuses and writes nothing; the document stays dirty.
 *
 * The window left after step 4 is the one a Markdown save already accepts.
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import type * as Y from "yjs";
import {
  MAX_FILE_SIZE,
  Y_MAP_DOCUMENT_META,
  Y_MAP_EXTERNAL_CONFLICT,
} from "../../shared/constants.js";
import { type SnapshotOutcome, snapshotBeforeFirstWrite } from "../file-io/doc-backup.js";
import { atomicWrite } from "../file-io/index.js";
import { PmdWorkerRefusal, savePmdInWorker } from "../file-io/md-parse.js";
import type { PmdSavePayload, PmdSaveRefusalKind } from "../file-io/md-parse-worker.js";
import { yDocToMdast } from "../file-io/mdast-ydoc.js";
import type { CommentsOut } from "../file-io/pmd/comments-out.js";
import type { PmdNotice } from "../file-io/pmd/file.js";
import type { FormAnswer } from "../file-io/pmd/form-answers.js";
import { decodePmd } from "../file-io/pmd-adapter.js";
import { readRegularFile } from "../file-io/regular-file.js";
import { rearmWatch, recordSelfWrite, suppressNextChange } from "../file-watcher.js";
import { resolveAppDataDir } from "../platform.js";
import { cellsStillOwed } from "../session/older-cells-owed.js";
import { getDocument } from "../yjs/provider.js";
import { hashVersion, setBase } from "./base-version.js";
import { contentGeneration } from "./content-generation.js";
import { mayStillGo } from "./pmd-comments-out.js";
import { keptAnswers, noteAnswers } from "./pmd-kept-answers.js";
import { keepLayout } from "./pmd-save-layout.js";
import { spotMessage, spotRange } from "./pmd-save-spot.js";
import { getOpenDocs, type OpenDoc } from "./registry.js";
import { isReloadInProgress } from "./watcher.js";

const EXPORT_HINT = "Nothing was written; Save As writes your edits to a Markdown copy beside it.";

/** A `.pmd` save that refused. Its message names no path and no file text. */
export class PmdSaveRefusal extends Error {
  constructor(
    message: string,
    readonly code: "PMD_DISK_INVALID" | "PMD_SAVE_REFUSED" | "PARSE_BUSY",
    /** Flat offsets of the text the save could not write, when that is known. */
    readonly spot?: { from: number; to: number },
    /** The error behind it, for the log only (which limit refused, say); never shown. */
    options?: { cause: unknown },
  ) {
    super(message, options);
    this.name = "PmdSaveRefusal";
  }
}

export type PmdSaveOutcome =
  /** `hidden`: the file holds hidden text (SPEC 4), whoever put it there. */
  | {
      kind: "written" | "unchanged";
      notices: string[];
      hidden: boolean;
      /** Those of `notices` about form answers that left the file or came back. */
      answersMoved?: string[];
    }
  | {
      kind: "skipped";
      skipCode: "FILE_MODIFIED" | "EXTERNAL_CONFLICT" | "SOURCE_MISSING" | "SAVE_IN_PROGRESS";
      reason?: string;
    };

/**
 * A skip for a change inside Tandem (a restore, reload or reopen during the
 * merge): nothing changed on disk, so not FILE_MODIFIED, whose message sends
 * the user to a conflict banner that does not exist. Retrying is the remedy.
 */
const CHANGED_IN_TANDEM = {
  kind: "skipped",
  skipCode: "SAVE_IN_PROGRESS",
  reason: "The document changed while it was saving; save again",
} as const;

/** Until then the document lacks characters that are in the file (`pmd-refill-cells.ts`). */
const CELLS_OWED = {
  kind: "skipped",
  skipCode: "SAVE_IN_PROGRESS",
  reason: "Tandem is still comparing the document with its file; save again in a moment",
} as const;

/** The file is gone: the main save path's code for it. */
const SOURCE_GONE = {
  kind: "skipped",
  skipCode: "SOURCE_MISSING",
  reason: "Source file no longer exists",
} as const;

export interface PmdSaveInput {
  id: string;
  doc: Y.Doc;
  docState: OpenDoc;
  /** The conflict flag's raw value as the caller read it, for an identity check. */
  rawConflict: unknown;
  /** What to do to the file's comments; absent leaves them alone. */
  comments?: CommentsOut;
}

/**
 * Read a file that must be a regular file within the size limit, through one
 * handle. "changing" for one another program is still writing: a change on
 * disk, not a file Tandem can't save into.
 */
async function readDisk(filePath: string): Promise<Buffer | "changing"> {
  const bytes = await readRegularFile(filePath);
  if (bytes) return bytes;
  throw new PmdSaveRefusal(
    `The file on disk is no longer a Portable Markdown file Tandem can save into. ${EXPORT_HINT}`,
    "PMD_DISK_INVALID",
  );
}

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function invalidDisk(): PmdSaveRefusal {
  return new PmdSaveRefusal(
    `The file on disk is not a Portable Markdown 0.1 file Tandem can save into (it may have ` +
      `been changed, or have Windows line endings). ${EXPORT_HINT}`,
    "PMD_DISK_INVALID",
  );
}

/** Content-free by construction, like every refusal here: it reaches logs and Claude. */
function saveRefusalText(kind: PmdSaveRefusalKind): string {
  if (kind === "too-many-comments") {
    return `This file has too many comments for Tandem to keep in place while saving. ${EXPORT_HINT}`;
  }
  if (kind === "removed-definition") {
    return (
      "Text in the document uses a link definition that was removed. " +
      "Undo the deletion or type the definition back as it was, or delete the link or image that uses it, then save again. " +
      EXPORT_HINT
    );
  }
  return `Tandem couldn't write this edit without changing other text in the file. ${EXPORT_HINT}`;
}

/** Translate a worker failure into a save refusal, never the read copy of a parse limit. */
function workerFailure(err: unknown, doc: Y.Doc | undefined, edited: string): Error {
  if (err instanceof PmdWorkerRefusal) {
    if ("pmdFile" in err.refusal) return invalidDisk();
    const { pmdSave, spot } = err.refusal;
    return spot
      ? new PmdSaveRefusal(
          `${spotMessage(spot)} ${EXPORT_HINT}`,
          "PMD_SAVE_REFUSED",
          doc && spotRange(doc, edited, spot),
        )
      : new PmdSaveRefusal(saveRefusalText(pmdSave), "PMD_SAVE_REFUSED");
  }
  const code = (err as { code?: unknown } | null)?.code;
  if (code === "PARSE_BUSY") {
    return new PmdSaveRefusal(
      "Tandem is busy reading other files. Try saving again in a moment.",
      "PARSE_BUSY",
    );
  }
  if (code === "FILE_TOO_LARGE") {
    return new PmdSaveRefusal(
      `This file is too large or complex for Tandem to save into. ${EXPORT_HINT}`,
      "PMD_SAVE_REFUSED",
      undefined,
      // The log line prints the cause, whose `reason` names the limit (parse-time…).
      { cause: err },
    );
  }
  return err instanceof Error ? err : new Error(String(err));
}

/** All but a dropped layout: `keepLayout` speaks of that, once it knows whether it is back. */
type Told = Exclude<PmdNotice, { kind: "layout-dropped" }>;
type NoticeOf<K extends Told["kind"]> = Extract<Told, { kind: K }>;

/** "1 table block was" / "2 table blocks were". */
const counted = (count: number, one: string, many: string) => (count === 1 ? one : many);

/**
 * Beside `answers-removed`: where else the answers are. Undo is the user's own,
 * so it does not bring back a field that Claude deleted, and the copy does.
 */
const COPY = "The file from before is in Version history.";
/** The answers are then in the app's memory alone. */
const NO_COPY =
  "No backup copy of the file from before could be kept, so they can only come back while this file stays open here.";

const NOTICE_TEXT: { [K in Told["kind"]]: (n: NoticeOf<K>) => string } = {
  "signature-kept": () => "The file's signature no longer matches the edited text.",
  "marks-dropped": () =>
    "Some formatting wasn't saved: Portable Markdown has no underline, highlight, sub- or superscript, and some marks can't be written where they stand.",
  reshaped: () =>
    "Some text was saved in a slightly different block structure; reopen the file to see it as saved.",
  "directive-closed": (n) =>
    `${n.count} ${counted(n.count, "table block was missing its", "table blocks were missing their")} closing line, which was put back.`,
  "html-closed": (n) =>
    `${n.count} raw HTML ${counted(n.count, "block that never ended was", "blocks that never ended were")} given an end line, so the text after ${counted(n.count, "it", "them")} stays separate.`,
  "directive-unwrapped": (n) =>
    `${n.count} ${counted(n.count, "closing line left behind by a deleted block was", "closing lines left behind by a deleted block were")} removed.`,
  "stray-closer": (n) =>
    `${n.count} closing ${counted(n.count, "line has", "lines have")} no box to close, so the file's pages can't be shown. Delete ${counted(n.count, "the leftover ::: line", "the leftover ::: lines")} and save again.`,
  "answers-removed": (n) =>
    `${n.count} form ${counted(n.count, "answer was", "answers were")} left out of the file, because ${counted(n.count, "its field is", "their fields are")} no longer in the document. To bring ${counted(n.count, "it", "them")} back, put the ${counted(n.count, "field", "fields")} back (with undo, if you deleted ${counted(n.count, "it", "them")}) and save again.`,
  "answers-restored": (n) =>
    `${n.count} form ${counted(n.count, "answer was", "answers were")} put back with ${counted(n.count, "its field", "their fields")}.`,
  "duplicate-ids": (n) =>
    `${n.count} ${counted(n.count, "id is", "ids are")} now used more than once in the file.`,
  "comments-remapped": (n) => {
    const lost = n.counts.madeDocumentLevel + n.counts.highlightsDropped;
    if (lost === 0) return "The file's comments were kept in place.";
    return `The file's comments were kept in place; ${lost} no longer ${counted(lost, "points", "point")} at specific text.`;
  },
};

/** One sentence per notice, safe for Claude to read (counts, never file text). */
export function describePmdNotices(notices: readonly PmdNotice[]): string[] {
  return notices
    .filter((n): n is Told => n.kind !== "layout-dropped")
    .map((n) => (NOTICE_TEXT[n.kind] as (n: Told) => string)(n));
}

/** True when nothing that replaces or flags the document changed since `before`. */
function unchangedSince(
  input: PmdSaveInput,
  before: { generation: number; mtimeMs: number; size: number },
  written: CommentsOut["put"],
): Extract<PmdSaveOutcome, { kind: "skipped" }> | null {
  const { id, doc, docState, rawConflict } = input;
  if (doc.getMap(Y_MAP_DOCUMENT_META).get(Y_MAP_EXTERNAL_CONFLICT) !== rawConflict) {
    return { kind: "skipped", skipCode: "EXTERNAL_CONFLICT" };
  }
  if (
    contentGeneration(doc) !== before.generation ||
    isReloadInProgress(id) ||
    getDocument(id) !== doc ||
    getOpenDocs().get(id) !== docState ||
    // One resolved, removed or held back meanwhile must not go out in the file.
    // Only the comments the text holds: after merge()'s fallback it holds none.
    !mayStillGo(doc, written)
  ) {
    return CHANGED_IN_TANDEM;
  }
  const onDisk = { kind: "skipped", skipCode: "FILE_MODIFIED" } as const;
  try {
    const st = fs.statSync(docState.filePath);
    if (st.mtimeMs !== before.mtimeMs || st.size !== before.size) return onDisk;
  } catch {
    return onDisk;
  }
  return null;
}

/** A merge's result, and whether it fell back to the text alone (`commentsLeft` is set either way). */
type Merged = PmdSavePayload & { textOnly?: true };

/** The comments the merged text may hold: none after `merge()` fell back to the text alone. */
export const commentsWritten = (input: PmdSaveInput, payload: Merged): CommentsOut["put"] =>
  payload.textOnly ? [] : (input.comments?.put ?? []);

const MODIFIED = { kind: "skipped", skipCode: "FILE_MODIFIED" } as const;

/** The bytes a save merges into, or why there are none to merge into now. */
async function readFirst(filePath: string): Promise<Buffer | PmdSaveOutcome> {
  if (cellsStillOwed(filePath)) return CELLS_OWED;
  const bytes = await readDisk(filePath).catch(nullIfMissing);
  if (bytes === null) return SOURCE_GONE;
  return bytes === "changing" ? MODIFIED : bytes;
}

const sameBytes = (again: Buffer | "changing", was: Buffer) =>
  again !== "changing" && again.equals(was);

/** A read's rejection: null for a file that is gone, otherwise rethrown. */
function nullIfMissing(err: unknown): null {
  if (isMissing(err)) return null;
  throw err;
}

async function merge(
  diskText: string,
  edited: string,
  kept: readonly FormAnswer[],
  comments?: CommentsOut,
): Promise<Merged> {
  try {
    return JSON.parse(await savePmdInWorker(diskText, edited, comments, kept)) as PmdSavePayload;
  } catch (err) {
    // A refusal is of the edit, which runs first. Anything else may be the
    // comments, and a comment never costs an edit: once more without them.
    const code = (err as { code?: unknown } | null)?.code;
    if (!comments || err instanceof PmdWorkerRefusal || code === "PARSE_BUSY") throw err;
    return {
      ...(await merge(diskText, edited, kept)),
      commentsLeft: comments.put.length,
      textOnly: true,
    };
  }
}

/** What there is to say of the form answers a save took out, given what became of the copy. */
function removedNews(payload: Merged, copy: SnapshotOutcome): string[] {
  const told = describePmdNotices(payload.notices.filter((n) => n.kind === "answers-removed"));
  if (told.length === 0) return told;
  return [...told, copy === "written" || copy === "skipped-identical" ? COPY : NO_COPY];
}

/**
 * Keep what a save took out, unless the file was closed or reloaded while it was
 * written. The document open now may not be the one that was saved.
 */
function noteAfterWrite(
  { id, doc }: PmdSaveInput,
  generation: number,
  answers: Merged["answers"],
): void {
  if (!getOpenDocs().has(id) || contentGeneration(doc) !== generation) return;
  noteAnswers(getDocument(id) ?? doc, answers);
}

/** Merge the edit into the `.pmd` on disk and write it (see the header for the order). */
export async function savePmdToDisk(input: PmdSaveInput): Promise<PmdSaveOutcome> {
  const { id, doc, docState } = input;
  // 1. Synchronously, with the caller's dirty snapshot.
  const edited = JSON.stringify(yDocToMdast(doc));
  const generation = contentGeneration(doc);
  const kept = keptAnswers(doc);

  // 2. The disk bytes, unless the file went away since the caller's stat.
  const diskBytes = await readFirst(docState.filePath);
  if (!Buffer.isBuffer(diskBytes)) return diskBytes;
  let diskText: string;
  try {
    diskText = decodePmd(diskBytes);
  } catch {
    throw invalidDisk();
  }
  let payload: Merged;
  try {
    payload = await merge(diskText, edited, kept, input.comments);
  } catch (err) {
    // Offsets of a document replaced meanwhile would point at other text.
    throw workerFailure(err, getDocument(id) === doc ? doc : undefined, edited);
  }
  const notices = describePmdNotices(payload.notices);
  const left = payload.commentsLeft ?? 0;
  if (left > 0) {
    notices.push(
      `${left} ${counted(left, "comment", "comments")} couldn't be written into the file and ${counted(left, "stays", "stay")} in Tandem only.`,
    );
  }
  const { hidden } = payload;
  if (!payload.changed) return { kind: "unchanged", notices, hidden };
  if (Buffer.byteLength(payload.text) > MAX_FILE_SIZE) {
    throw new PmdSaveRefusal(
      `The saved file would be too large for Tandem to open. ${EXPORT_HINT}`,
      "PMD_SAVE_REFUSED",
    );
  }
  const laidOut = await keepLayout(docState.filePath, diskText, payload);
  if (laidOut.notice) notices.unshift(laidOut.notice);
  const { text } = laidOut;

  // 3. The file is still what was merged into, read again by path.
  const modified = MODIFIED;
  let again: Buffer | "changing";
  let st: fs.Stats;
  try {
    st = await fsp.stat(docState.filePath);
    again = await readDisk(docState.filePath);
  } catch (err) {
    // Gone, renamed or replaced while the merge ran: an external change.
    if (isMissing(err)) return SOURCE_GONE;
    if (err instanceof PmdSaveRefusal) return modified;
    throw err;
  }
  if (!sameBytes(again, diskBytes)) return modified;

  const copy = await snapshotBeforeFirstWrite(docState.filePath, {
    appDataDir: resolveAppDataDir(),
    documentId: id,
    // An answer that leaves the file may be in no other copy of it. Bytes
    // already kept are not kept twice, so a save skipped below costs one copy.
    ignoreRunGate: payload.answers.removed.length > 0,
  });

  // 4. No await from here to the write.
  const changed = unchangedSince(
    input,
    { generation, mtimeMs: st.mtimeMs, size: st.size },
    commentsWritten(input, payload),
  );
  if (changed) return changed;
  try {
    suppressNextChange(docState.filePath);
    await atomicWrite(docState.filePath, text);
    setBase(id, hashVersion(text));
    recordSelfWrite(docState.filePath, text);
  } finally {
    rearmWatch(docState.filePath);
  }
  laidOut.written();
  noteAfterWrite(input, generation, payload.answers);
  const removed = removedNews(payload, copy);
  notices.push(...removed.slice(1));
  const restored = payload.notices.filter((n) => n.kind === "answers-restored");
  const answersMoved = [...removed, ...describePmdNotices(restored)];
  return { kind: "written", notices, hidden, answersMoved };
}
