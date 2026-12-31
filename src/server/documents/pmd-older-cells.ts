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
 *   it no longer matches the table there: `refillCellEdges` puts them back.
 */

import { readFile } from "node:fs/promises";
import * as Y from "yjs";
import { withInternal } from "../../shared/origins.js";
import { LEAF_CHAR } from "../../shared/pmd/block-digest.js";
import type { SessionData } from "../../shared/types.js";
import { withOpenRetry } from "../annotations/write-retry.js";
import { decodePmd, parsePmd, pmdAdapter } from "../file-io/pmd-adapter.js";

/**
 * Can a table cell of `source` have such a character at an edge? If not, an older
 * version read the file as it is read now. By pipes alone, so it can say yes for a
 * line that is no table's.
 */
export function mayHaveCellEdges(source: string): boolean {
  return /\|[ \t]*[^\S \t\r\n]|[^\S \t\r\n][ \t]*\|/.test(source);
}

/** A `.pmd`'s body in a document of its own, to compare with. */
export async function pmdScratchDoc(source: string, asBefore8 = false): Promise<Y.Doc> {
  const prepared = await parsePmd(source, asBefore8);
  const doc = new Y.Doc();
  withInternal(doc, () => pmdAdapter.apply(doc, prepared));
  return doc;
}

/** The one text of a cell the loader made, or `undefined` for a cell of any other shape. */
function cellText(cell: unknown): Y.XmlText | undefined {
  if (!(cell instanceof Y.XmlElement) || cell.length !== 1) return undefined;
  const para = cell.get(0);
  if (!(para instanceof Y.XmlElement) || para.length !== 1) return undefined;
  const text = para.get(0);
  return text instanceof Y.XmlText ? text : undefined;
}

const plain = (text: Y.XmlText): string =>
  text
    .toDelta()
    .map(({ insert }: { insert: unknown }) => (typeof insert === "string" ? insert : LEAF_CHAR))
    .join("");

interface TableCells {
  cells: Y.XmlText[];
  /** The same for a table and for how an older version read it. */
  key: string;
}

/** The cells of the tables that read alike, in order. */
function byKey(tables: TableCells[]): Map<string, Y.XmlText[][]> {
  const out = new Map<string, Y.XmlText[][]>();
  for (const { key, cells } of tables) {
    const same = out.get(key);
    if (same) same.push(cells);
    else out.set(key, [cells]);
  }
  return out;
}

/** The tables of `doc`, wherever they are. One with a cell of another shape is left out. */
function tablesOf(doc: Y.Doc): TableCells[] {
  const out: TableCells[] = [];
  const visit = (parent: Y.XmlFragment): void => {
    for (const el of parent.toArray()) {
      if (!(el instanceof Y.XmlElement)) continue;
      if (el.nodeName !== "table") {
        visit(el);
        continue;
      }
      const rows = el
        .toArray()
        .map((r) => (r instanceof Y.XmlElement ? r.toArray().map(cellText) : []));
      const cells = rows.flat().filter((c) => c !== undefined);
      if (cells.length < rows.flat().length) continue;
      out.push({ cells, key: JSON.stringify(rows.map((r) => r.map((c) => c && plain(c).trim()))) });
    }
  };
  visit(doc.getXmlFragment("default"));
  return out;
}

/** Give `cell` what the file's `now` holds around its text. The two differ only there. */
function refill(cell: Y.XmlText, now: string): void {
  const old = plain(cell);
  const at = now.indexOf(old);
  if (at < 0) return;
  const lead = now.slice(0, at);
  const tail = now.slice(at + old.length);
  if (tail) cell.insert(cell.length, tail, {});
  if (lead) cell.insert(0, lead, {});
}

/**
 * Put back what an older version left out at the edges of the table cells of a
 * restored session. Only in a table that is otherwise the one in the file: in one
 * that was edited there is no telling what the user did. Never throws, since the
 * session holds edits that are nowhere else.
 */
export async function refillCellEdges(
  doc: Y.Doc,
  filePath: string,
  session: Pick<SessionData, "format" | "modelRevision">,
): Promise<void> {
  if (session.format !== "pmd" || (session.modelRevision ?? 0) >= 8) return;
  let file: Y.Doc | undefined;
  try {
    if (tablesOf(doc).length === 0) return;
    // Safe FS sink (CodeQL js/path-injection): the path `openValidated` screened, whose
    // session is being restored. An open without one reads the same file.
    // The chance does not come again (the next session write is stamped 8), so a file
    // that Windows holds for a moment is waited for.
    let raw = Buffer.alloc(0);
    await withOpenRetry(async () => (raw = await readFile(filePath)));
    const source = decodePmd(raw);
    // `&nbsp;` was never lost, so a file without such a character has nothing to put back.
    if (!mayHaveCellEdges(source)) return;
    file = await pmdScratchDoc(source);
    const now = byKey(tablesOf(file));
    withInternal(doc, () => {
      for (const [key, held] of byKey(tablesOf(doc))) {
        // Tables that read alike are paired in order, so not if one came or went.
        const same = now.get(key);
        if (same?.length !== held.length) continue;
        held.forEach((cells, t) => cells.forEach((cell, k) => refill(cell, plain(same[t][k]))));
      }
    });
  } catch (err) {
    console.error(
      "[Tandem] Could not compare a restored session's tables with the file:",
      err instanceof Error ? err.message : err,
    );
  } finally {
    file?.destroy();
  }
}
