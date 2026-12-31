/**
 * `.pmd` table cells across model revision 8.
 *
 * Before it, a cell was trimmed with `trim()`, so a no-break space, U+FEFF or
 * any other Unicode space at its edge was read as nothing. Two things written by
 * such a version outlive the upgrade:
 *
 * - a comment file, whose offsets count the text without those characters:
 *   `stale-session-anchors.ts` reads the file as it was read then;
 * - a session with unsaved edits, which is restored as it was read. Saved like
 *   that, a table nobody touched would lose those characters from the file, since
 *   it no longer matches the table there: `pmd-refill-cells.ts` puts them back.
 */

import * as Y from "yjs";
import { withInternal } from "../../shared/origins.js";
import { parsePmd, pmdAdapter } from "../file-io/pmd-adapter.js";

/**
 * Can a table cell of `source` have such a character at an edge? If not, an older
 * version read the file as it is read now. By pipes alone, so it can say yes for a
 * line that is no table's.
 */
export function mayHaveCellEdges(source: string): boolean {
  return /\|[ \t]*(?!\r\n)[^\S \t\n]|[^\S \t\n][ \t]*\|/.test(source);
}

/** A `.pmd`'s body in a document of its own, to compare with. */
export async function pmdScratchDoc(source: string, asBefore8 = false): Promise<Y.Doc> {
  const prepared = await parsePmd(source, asBefore8);
  const doc = new Y.Doc();
  try {
    withInternal(doc, () => pmdAdapter.apply(doc, prepared));
  } catch (err) {
    doc.destroy();
    throw err;
  }
  return doc;
}
