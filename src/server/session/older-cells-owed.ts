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
import type { SessionData } from "../../shared/types.js";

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

/** The last model revision before `.pmd` text was read by the rules of spec 73abfee. */
const OLDER_FORMS = 10;

/**
 * Say in the document itself that it holds text read by those older rules. Under an older
 * revision, so that once its edits are saved, the next start reads it from its file.
 */
export function noteOlderForms(
  doc: Y.Doc,
  session: Pick<SessionData, "format" | "modelRevision">,
): void {
  if (session.format !== "pmd" || (session.modelRevision ?? 0) > OLDER_FORMS) return;
  withInternal(doc, () => doc.getMap(Y_MAP_DOCUMENT_META).set(Y_MAP_PMD_OLDER_FORMS, true));
}

/** The model revision a session of this file is written under. */
export function revisionToStamp(filePath: string, doc: Y.Doc): number {
  const older = doc.getMap(Y_MAP_DOCUMENT_META).get(Y_MAP_PMD_OLDER_FORMS) === true;
  return owed.get(filePath)?.revision ?? (older ? OLDER_FORMS : DOCUMENT_MODEL_REVISION);
}
