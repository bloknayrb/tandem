/**
 * Restored `.pmd` sessions from before model revision 8 whose table cells are not yet
 * put right against the file (`documents/pmd-refill-cells.ts`), by file path.
 *
 * Such a document is written to its session under its old revision, so that a restart
 * before then asks again. And it is not saved while a try is still to come: the save
 * would take the characters out of the file they are to come from.
 */

import type * as Y from "yjs";
import {
  DOCUMENT_MODEL_REVISION,
  Y_MAP_DOCUMENT_META,
  Y_MAP_PMD_OLDER_FORMS,
} from "../../shared/constants.js";
import { withInternal } from "../../shared/origins.js";
import { olderRevisionOf } from "../file-io/pmd-older-mark.js";

const owed = new Map<string, { revision: number; trying: boolean }>();

export const oweCells = (filePath: string, revision = 0): void =>
  void owed.set(filePath, { revision, trying: true });

export const cellsPutRight = (filePath: string): void => void owed.delete(filePath);

/** No more tries in this run. The file can be saved again, and the next start asks again. */
export function cellsGivenUp(filePath: string): void {
  const entry = owed.get(filePath);
  if (entry) entry.trying = false;
}

export const cellsStillOwed = (filePath: string): boolean => owed.get(filePath)?.trying === true;

/** The first and the last model revision whose `.pmd` text was read as the last one's was. */
const CELLS_RIGHT = 8;
const OLDER_FORMS = 10;

/**
 * Say in the document itself that it may hold `.pmd` text read by the rules from before
 * spec 73abfee: a session's, or a restored backup's, which does not say by which it was
 * read. It is kept under that revision, so that once its edits are saved, the next start
 * reads it from its file. Cells from before 8 have a note of their own (`oweCells`).
 */
export function noteOlderForms(doc: Y.Doc, revision = OLDER_FORMS): void {
  if (revision > OLDER_FORMS) return;
  const older = Math.max(revision, CELLS_RIGHT);
  withInternal(doc, () => doc.getMap(Y_MAP_DOCUMENT_META).set(Y_MAP_PMD_OLDER_FORMS, older));
}

/** The model revision a session of this file is written under. */
export function revisionToStamp(filePath: string, doc: Y.Doc): number {
  return owed.get(filePath)?.revision ?? olderRevisionOf(doc) ?? DOCUMENT_MODEL_REVISION;
}
