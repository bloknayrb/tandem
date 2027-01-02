/**
 * The source view of a `.pmd`: its body as text, and an edited body put back.
 *
 * The text is the `%PMD:body` section of what a Save would write now, so it is
 * never the whole file: styles, assets, form answers, comments and the
 * signature are other sections, and none of them is shown or replaced here.
 *
 * An apply never writes the file. It swaps the new body into the open document,
 * as a Version history restore does (`pmd-restore.ts`), and leaves it unsaved:
 * a `.pmd` changes on disk only when the user presses Save. Before that it runs
 * the save the document would then get, without writing, so text that could
 * never be saved is refused while the user still has it in front of them.
 *
 * Every message here is free of the document's text: one can reach a log.
 */
import * as Y from "yjs";
import { MAX_FILE_SIZE } from "../../shared/constants.js";
import { crossBasename } from "../../shared/cross-basename.js";
import type { MarkdownSource } from "../../shared/markdown-source.js";
import { withInternal } from "../../shared/origins.js";
import { MENDABLE, RESERVED_LINE, type SourceCheck } from "../../shared/pmd/source-check.js";
import { generateNotificationId } from "../../shared/utils.js";
import { snapshotUnsavedEdits } from "../file-io/doc-backup.js";
import { getAdapter, type Prepared } from "../file-io/index.js";
import { PmdWorkerRefusal, savePmdInWorker } from "../file-io/md-parse.js";
import type { PmdSavePayload } from "../file-io/md-parse-worker.js";
import { yDocToMdast } from "../file-io/mdast-ydoc.js";
import { bodyOfFile, reservedLineAt } from "../file-io/pmd/container.js";
import type { FormAnswer } from "../file-io/pmd/form-answers.js";
import { withBody } from "../file-io/pmd/source-check.js";
import { decodePmd } from "../file-io/pmd-adapter.js";
import { checkSource, PmdPagesError } from "../file-io/pmd-pages.js";
import { readRegularFile } from "../file-io/regular-file.js";
import { pushNotification } from "../notifications.js";
import { resolveAppDataDir } from "../platform.js";
import { cellsStillOwed } from "../session/older-cells-owed.js";
import { changesOf } from "../yjs/content-changes.js";
import { getDocument } from "../yjs/provider.js";
import { readPendingConflict } from "./conflict.js";
import { isDirty } from "./dirty.js";
import { DocumentChangedError, MAX_SOURCE_BYTES, sourceOf } from "./markdown-source.js";
import { carryAnswers, keptAnswers } from "./pmd-kept-answers.js";
import { swapBody } from "./pmd-restore.js";
import type { OpenDoc } from "./registry.js";
import { assertSourceFits } from "./sync-state-cap.js";

/** Why there is no source to show, or why an edited one was not applied. */
export class PmdSourceRefusal extends Error {
  constructor(
    readonly label: string,
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "PmdSourceRefusal";
  }
}

const NOTHING_APPLIED = "Nothing was applied.";

const tooLong = () =>
  new PmdSourceRefusal(
    "FILE_TOO_LARGE",
    413,
    "This document's text is too long for the source view.",
  );
const busy = (message: string) => new PmdSourceRefusal("BUSY", 503, message);
const changedOnDisk = () =>
  new PmdSourceRefusal(
    "EXTERNAL_CONFLICT",
    409,
    "This file changed on disk while you had unsaved edits. Go back to the formatted editor and choose Keep or Reload first.",
  );

/** The file's text, which a save would merge into. */
async function readDiskText(filePath: string): Promise<string> {
  let bytes: Buffer | null | "changing";
  try {
    bytes = await readRegularFile(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      throw busy("Tandem can't read the file just now. Try again in a moment.");
    }
    throw new PmdSourceRefusal(
      "FILE_GONE",
      404,
      "The file isn't where it was opened, so its source can't be edited. If you changed something here, copy it, then discard the changes.",
    );
  }
  if (bytes === "changing") {
    throw busy("Another program is writing this file. Try again in a moment.");
  }
  if (bytes) {
    try {
      return decodePmd(bytes);
    } catch {
      // Not UTF-8: refused below, as any other file a save can't go into.
    }
  }
  throw invalidDisk();
}

const invalidDisk = () =>
  new PmdSourceRefusal(
    "PMD_DISK_INVALID",
    422,
    "Tandem can't save into this file as it is on disk, so its source can't be edited here. If you changed something, copy it, then discard the changes.",
  );

/** What a save would write into `diskText` for `editedJson`, or why it would not. */
async function merged(
  diskText: string,
  editedJson: string,
  kept: readonly FormAnswer[],
  refused: (removedDefinition: boolean) => PmdSourceRefusal,
): Promise<{ text: string; source: MarkdownSource }> {
  let payload: PmdSavePayload;
  try {
    payload = JSON.parse(await savePmdInWorker(diskText, editedJson, undefined, kept));
  } catch (err) {
    if (err instanceof PmdWorkerRefusal) {
      if ("pmdFile" in err.refusal) throw invalidDisk();
      throw refused(err.refusal.pmdSave === "removed-definition");
    }
    const code = (err as { code?: unknown } | null)?.code;
    if (code === "PARSE_BUSY") {
      throw busy("Tandem is busy reading other files. Try again in a moment.");
    }
    if (code === "FILE_TOO_LARGE") throw tooLong();
    throw err;
  }
  const { text } = payload;
  return { text, source: sourceOf(bodyOfFile(text) ?? "") };
}

interface Reading {
  doc: Y.Doc;
  /** `changesOf` the document when its text was taken. */
  changes: number;
  diskText: string;
  /** The whole file a save would write. */
  text: string;
  source: MarkdownSource;
}

async function read(entry: Pick<OpenDoc, "id" | "filePath">): Promise<Reading> {
  const doc = getDocument(entry.id);
  if (!doc) throw busy("The document isn't loaded yet. Try again in a moment.");
  if (cellsStillOwed(entry.filePath)) {
    throw busy("Tandem is still comparing this document with its file. Try again in a moment.");
  }
  // The editor's text was not made from the file as it is now: merging the two
  // would answer the question the banner asks.
  if (readPendingConflict(doc)) throw changedOnDisk();
  const diskText = await readDiskText(entry.filePath);
  // No await from here to the tree, so the count is of the text that is read.
  const changes = changesOf(doc);
  const { text, source } = await merged(
    diskText,
    JSON.stringify(yDocToMdast(doc)),
    keptAnswers(doc),
    () =>
      new PmdSourceRefusal(
        "CANNOT_MERGE",
        422,
        "Tandem couldn't save this document as it is now, so its source can't be edited. If you changed something here, copy it, then discard the changes. Go back to the formatted editor and save, to see what stands in the way.",
      ),
  );
  return { doc, changes, diskText, text, source };
}

/** The source of an open `.pmd` as it is now. Throws {@link PmdSourceRefusal}. */
export async function readPmdSource(
  entry: Pick<OpenDoc, "id" | "filePath">,
): Promise<MarkdownSource> {
  const { source } = await read(entry);
  if (Buffer.byteLength(source.markdown) > MAX_SOURCE_BYTES) throw tooLong();
  return source;
}

/** The new body as the document would hold it, and what a save would make of it. */
async function dryRun(
  doc: Y.Doc,
  diskText: string,
  markdown: string,
): Promise<{ prepared: Prepared; source: MarkdownSource }> {
  const text = withBody(diskText, markdown);
  if (text === null) {
    throw new PmdSourceRefusal(
      "RESERVED_LINE",
      422,
      `A line of this text starts with %PMD:, which only the file's own sections may. Change that line. ${NOTHING_APPLIED}`,
    );
  }
  if (Buffer.byteLength(text) > MAX_FILE_SIZE) throw tooLong();
  // `assertSourceFits` names no file: its message is for this view.
  const prepared = await assertSourceFits(doc, "pmd", text, "This document");
  const scratch = new Y.Doc();
  try {
    withInternal(scratch, () => getAdapter("pmd").apply(scratch, prepared));
    const { source } = await merged(
      diskText,
      JSON.stringify(yDocToMdast(scratch)),
      keptAnswers(doc),
      (removedDefinition) =>
        new PmdSourceRefusal(
          "CANNOT_MERGE",
          422,
          removedDefinition
            ? `This text uses a link definition that is no longer in it. Put the definition back, or take out the link or picture that uses it. ${NOTHING_APPLIED}`
            : `Tandem couldn't save this text without changing other parts of it. ${NOTHING_APPLIED} Try a smaller change.`,
        ),
    );
    return { prepared, source };
  } finally {
    scratch.destroy();
  }
}

/** The revision of what the last apply put in a document. */
const applied = new WeakMap<Y.Doc, string>();

/**
 * The unsaved edits an apply replaced, as the file a save would have
 * made of them, in Version history. The editor's undo does not reach past a
 * replaced body, and a `.pmd` has no autosave, so nothing else holds them. Not
 * for a text that came from this view itself: Version history has room for three
 * such copies, and going back and forth would push out the one from before. Nor
 * for an apply that was refused, which is why it is written after the swap. A
 * failure does not stop the user's own edit, but they are told: the refusal
 * `snapshotUnsavedEdits` asks for is for edits someone else would discard.
 */
async function keepWhatWas(entry: OpenDoc, now: Reading): Promise<void> {
  const { outcome } = await snapshotUnsavedEdits(entry.filePath, now.text, {
    appDataDir: resolveAppDataDir(),
  });
  if (outcome === "written" || outcome === "skipped-identical") return;
  pushNotification({
    id: generateNotificationId(),
    type: "general-error",
    severity: "warning",
    message: `${crossBasename(entry.filePath)}: Tandem couldn't keep a copy of this document as it was before your change to its source.`,
    dedupKey: `pmd-source-copy:${entry.id}`,
    timestamp: Date.now(),
  });
}

function swap(entry: OpenDoc, doc: Y.Doc, prepared: Prepared): void {
  try {
    // The same document by the same hand, so a field typed back gets its answer.
    swapBody(entry.id, entry, doc, prepared, (run) => carryAnswers(doc, run), {});
  } catch (err) {
    // Worded for a restore.
    const { code } = err as { code?: unknown };
    if (code === "RELOAD_IN_PROGRESS") {
      throw busy(`Tandem is reading this file again. ${NOTHING_APPLIED} Try again in a moment.`);
    }
    if (code !== "NO_DOCUMENT") throw err;
    throw new PmdSourceRefusal("NO_DOCUMENT", 404, `This document was closed. ${NOTHING_APPLIED}`);
  }
}

/**
 * Put `markdown`, edited from the source `revision` names, in the place of the
 * document's body. Answers the source as it is afterwards, which can spell a
 * changed block another way (`_b_` as `*b*`). Throws {@link PmdSourceRefusal},
 * or `DocumentChangedError` when the document no longer reads as `revision`,
 * with nothing changed.
 */
export async function applyPmdSource(
  entry: OpenDoc,
  markdown: string,
  revision: string,
): Promise<MarkdownSource> {
  if (entry.readOnly) {
    throw new PmdSourceRefusal("READ_ONLY", 403, "This document is read-only.");
  }
  const now = await read(entry);
  const { doc } = now;
  if (now.source.revision !== revision) throw new DocumentChangedError();
  const { prepared, source } = await dryRun(doc, now.diskText, markdown);
  if (source.revision === revision) return source;

  // No await from here to the swap.
  if (readPendingConflict(doc) || changesOf(doc) !== now.changes) throw new DocumentChangedError();
  const onlyHere = isDirty(entry.id) && applied.get(doc) !== now.source.revision;
  swap(entry, doc, prepared);
  applied.set(doc, source.revision);
  if (onlyHere) await keepWhatWas(entry, now);
  return source;
}

/**
 * What stops the document from having pages with `markdown` as its body, and
 * whether an apply would put that right: a box never closed is given an end, and
 * a stray `:::` is left out, perhaps not as the user meant. Only ever advice
 * beside the text, never a reason to refuse it, so a check that can't be made is
 * an answer (`unchecked`) and not an error. `gone`: nobody waits for the answer
 * any more.
 */
export async function checkPmdSource(
  entry: OpenDoc,
  markdown: string,
  gone: () => boolean = () => false,
): Promise<SourceCheck> {
  const reserved = reservedLineAt(markdown.split("\n"));
  if (reserved >= 0) {
    const problem = { line: reserved + 1, code: RESERVED_LINE, message: "" };
    return { problems: [problem], carriesFonts: true };
  }
  const unchecked: SourceCheck = { problems: [], carriesFonts: true, unchecked: true };
  const doc = getDocument(entry.id);
  if (!doc) return unchecked;
  try {
    const diskText = await readDiskText(entry.filePath);
    const check = await checkSource(entry.id, diskText, markdown, keptAnswers(doc));
    const mendable = MENDABLE.some((c) => c === check.problems[0]?.code);
    if (!mendable || gone() || !(await mends(entry.id, doc, diskText, markdown))) return check;
    return { ...check, mended: true };
  } catch (err) {
    if (err instanceof PmdPagesError || err instanceof PmdSourceRefusal) return unchecked;
    throw err;
  }
}

/**
 * Whether nothing would stop the document's pages once `markdown` is applied.
 * All of it, not only the problem that was found: what else is wrong must not go
 * unsaid. A whole dry run, in the queue saves use: for the few codes it can be
 * true of, for which the window also waits longer between its checks.
 */
async function mends(id: string, doc: Y.Doc, diskText: string, markdown: string): Promise<boolean> {
  try {
    const { source } = await dryRun(doc, diskText, markdown);
    if (source.markdown === markdown) return false;
    const after = await checkSource(id, diskText, source.markdown, keptAnswers(doc));
    return after.problems.length === 0;
  } catch {
    // The text can't be applied as it is, and applying it says why.
    return false;
  }
}
