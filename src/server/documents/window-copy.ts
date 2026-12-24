/**
 * Keeping what a window still held when the server restarted (#2837).
 *
 * The generation gate makes a window throw its old Y.Doc away after a restart,
 * and rightly: merged back, it would bring deleted text back and double a
 * document that was parsed again. Text typed while the server was down, or just
 * before a crash, is only in that copy. The window sends it here once it has
 * seen that something is missing, and it is read as evidence, never merged:
 *
 * - its text is kept as a backup (or, where a document has none, as a
 *   scratchpad), like the edits any other discard would lose (ADR-057);
 * - the user's own pending comments that never arrived are written again, as
 *   new records on the live document.
 *
 * Replies are not carried: a client's write to the replies map is one of the
 * things accepted security entry #2576 rests on never happening.
 */

import * as Y from "yjs";
import {
  AUTO_SAVE_FORMATS,
  keepsUnsavedEditsOnDiscard,
  MAX_FILE_SIZE,
  Y_MAP_ANNOTATIONS,
} from "../../shared/constants.js";
import { withBrowser, withInternal } from "../../shared/origins.js";
import { scratchpadPath } from "../../shared/paths.js";
import type { WindowCommentsOutcome, WindowTextOutcome } from "../../shared/window-copy.js";
import { reconcileAnnotationKeys } from "../annotations/key-identity.js";
import { tombstoneDeletesRow } from "../annotations/pick-winner.js";
import { finiteRev } from "../annotations/schema.js";
import { getTombstones } from "../annotations/sync.js";
import { getFileSyncContext } from "../events/file-sync-registry.js";
import { getAdapter } from "../file-io/index.js";
import { docIdFromPath, extractText } from "../mcp/document-model.js";
import { getDocument } from "../yjs/provider.js";
import { keepUnsavedEdits, unsavedEditsText } from "./keep-unsaved.js";
import { openScratchpad } from "./open.js";
import { getOpenDocs, hasDoc } from "./registry.js";
import { captureRemapInput, lineHunks, remapOne } from "./reload-remap.js";

/** More than this in one copy is not a person's work while a server was down. */
const MAX_ADDED_COMMENTS = 1000;
const ANNOTATION_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Keep the text of `copy`, the window's version of `documentId`, unless the
 * open document already holds it. Never throws: nothing has been discarded on
 * the strength of the answer, so a failure is only something to report.
 */
export async function keepWindowText(
  documentId: string,
  copy: Y.Doc,
  copyId: string,
): Promise<WindowTextOutcome> {
  try {
    const entry = getOpenDocs().get(documentId);
    const live = entry ? getDocument(documentId) : undefined;
    if (!entry || !live) return await keepAsScratchpad(copy, "md", copyId);

    const text = unsavedEditsText(copy, entry.format);
    // Null for a format Tandem does not save, which has no backups either.
    if (text === null) {
      const shown = unsavedEditsText(copy, "md");
      if (shown !== null && shown === unsavedEditsText(live, "md")) return { kind: "nothing-lost" };
      return await keepAsScratchpad(copy, entry.format, copyId);
    }
    if (await liveHolds(live, text, entry.format)) return { kind: "nothing-lost" };
    if (keepsUnsavedEditsOnDiscard(entry) && fitsAFile(text)) {
      try {
        const kept = await keepUnsavedEdits(entry.filePath, text, undefined, undefined, "user");
        if (kept) return { kind: "backup", backupName: kept.name };
      } catch (err) {
        console.error("[window-copy] no backup for %s, using a scratchpad:", documentId, err);
      }
    }
    return await keepAsScratchpad(copy, entry.format, copyId);
  } catch (err) {
    console.error("[window-copy] the window's text for %s was not kept:", documentId, err);
    return { kind: "failed" };
  }
}

/** A larger backup could be kept but never restored. */
function fitsAFile(text: string): boolean {
  return Buffer.byteLength(text, "utf-8") <= MAX_FILE_SIZE;
}

/**
 * Whether the live document already reads as `text`. A document read back from
 * its file has been through the parser and the window's copy may not have (a
 * blank paragraph does not survive Markdown), so the same trip is allowed for.
 */
async function liveHolds(live: Y.Doc, text: string, format: string): Promise<boolean> {
  const liveText = unsavedEditsText(live, format);
  if (liveText === null) return false;
  if (text === liveText) return true;
  if (!AUTO_SAVE_FORMATS.has(format)) return false;
  const scratch = new Y.Doc();
  try {
    const adapter = getAdapter(format);
    const prepared = await adapter.parse(text);
    withInternal(scratch, () => adapter.apply(scratch, prepared));
    return unsavedEditsText(scratch, format) === liveText;
  } finally {
    scratch.destroy();
  }
}

/**
 * Keep the text as a scratchpad, for a document with no backups or when one
 * cannot be written. Named by `copyId`, so asking twice makes one.
 */
async function keepAsScratchpad(
  copy: Y.Doc,
  format: string,
  copyId: string,
): Promise<WindowTextOutcome> {
  const documentId = docIdFromPath(scratchpadPath(copyId));
  if (hasDoc(documentId)) return { kind: "scratchpad", documentId };
  // A scratchpad is Markdown, whatever the document was.
  const text = unsavedEditsText(copy, format === "pmd" ? "pmd" : "md");
  if (text === null || !fitsAFile(text)) return { kind: "failed" };
  await openScratchpad(text, { uuid: copyId, activate: false });
  return { kind: "scratchpad", documentId };
}

/**
 * Write the user's pending annotations that only `copy` has onto the open
 * document, or answer null when it is not open: which ones the server already
 * had is then unknown here, and the window has counted them. Synchronous from
 * the lookup to the write, so the document cannot be swapped, closed or edited
 * in between.
 *
 * Only for a document whose deletions are recorded: without tombstones, a
 * comment another window has just deleted looks exactly like one that never
 * arrived, so there the missing ones are only counted, as `lost`. The one
 * transaction is `withBrowser`, because that is what these
 * are: the held-in-Solo stamp and Claude's event follow as for any new comment.
 */
export function addMissingComments(documentId: string, copy: Y.Doc): WindowCommentsOutcome | null {
  const openDoc = getOpenDocs().get(documentId);
  const live = getDocument(documentId);
  if (!openDoc || !live) return null;
  const ledger = getFileSyncContext(documentId);

  // Reconciles both documents' keys, which must not happen inside `withBrowser`.
  reconcileAnnotationKeys(live);
  const input = captureRemapInput(copy, openDoc.filePath);
  const map = live.getMap(Y_MAP_ANNOTATIONS);
  const tombstones = ledger ? getTombstones(ledger.docHash) : [];
  const stones = new Map(tombstones.map((stone) => [stone.id, stone.rev]));
  const missing = [...input.entries.values()].flatMap((entry) => {
    const { id, ann } = entry;
    const wanted = ann.author === "user" && ann.status === "pending" && ANNOTATION_ID.test(id);
    if (!wanted || map.has(id)) return [];
    const stone = stones.get(id);
    return stone !== undefined && tombstoneDeletesRow(stone, finiteRev(ann)) ? [] : [entry];
  });
  if (!ledger || missing.length > MAX_ADDED_COMMENTS) {
    return { added: 0, unplaced: 0, lost: missing.length };
  }

  // The same arithmetic as a reload: old text and offsets come from the copy,
  // every anchor is minted on `live`.
  const newText = extractText(live);
  const hunks = lineHunks(input.oldText, newText);
  const placed = missing.map((entry) => remapOne(live, entry, input, hunks, newText));
  withBrowser(live, () => {
    for (const ann of placed) map.set(ann.id, ann);
  });
  const unplaced = placed.filter(({ range }, i) => {
    const { oldRange } = missing[i];
    return range.from === range.to && oldRange.from < oldRange.to;
  }).length;
  return { added: placed.length, unplaced, lost: 0 };
}
