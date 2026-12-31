/**
 * Restored `.pmd` sessions from before model revision 8 whose table cells are not yet
 * put right against the file (`documents/pmd-refill-cells.ts`), by file path.
 *
 * Such a document is written to its session under its old revision, so that a restart
 * before then asks again. And it is not saved while a try is still to come: the save
 * would take the characters out of the file they are to come from.
 */

import { DOCUMENT_MODEL_REVISION } from "../../shared/constants.js";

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

/** The model revision a session of this file is written under. */
export const revisionToStamp = (filePath: string): number =>
  owed.get(filePath)?.revision ?? DOCUMENT_MODEL_REVISION;
