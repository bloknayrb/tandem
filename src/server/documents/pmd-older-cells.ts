/**
 * `.pmd` table cells across model revision 8.
 *
 * Before it, a cell was trimmed with `trim()`, so a no-break space, U+FEFF or
 * any other Unicode space at its edge was read as nothing. Two things written by
 * such a version outlive the upgrade:
 *
 * - a comment file, whose offsets count the text without those characters:
 *   `asReadBefore8` gives the file as it was read, for `stale-session-anchors.ts`;
 * - a session with unsaved edits, which is restored as it was read. Saved like
 *   that, a table nobody touched would lose those characters from the file, since
 *   it no longer matches the table there: `refillCellEdges` puts them back.
 */

import { readFile } from "node:fs/promises";
import * as Y from "yjs";
import { withInternal } from "../../shared/origins.js";
import { LEAF_CHAR } from "../../shared/pmd/block-digest.js";
import { trimBlanks } from "../../shared/pmd/space.js";
import type { SessionData } from "../../shared/types.js";
import { decodePmd, pmdAdapter } from "../file-io/pmd-adapter.js";

/** `line` with what stands between two pipes trimmed. A backslash escapes what follows it. */
function trimCells(line: string): string {
  let out = "";
  let from = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\") i++;
    else if (line[i] === "|") {
      const part = line.slice(from, i);
      const cell = part.trim();
      // Before the first pipe stands a quote's `>` or an item's indentation.
      out += from === 0 || cell === trimBlanks(part) ? `${part}|` : ` ${cell} |`;
      from = i + 1;
    }
  }
  return out + line.slice(from);
}

/**
 * The file with its table cells trimmed as they used to be, or `undefined` when
 * that changes nothing. By line, without looking whether it is a table's: the
 * caller uses the reading only if its text has the hash it looks for.
 */
export function asReadBefore8(source: string): string | undefined {
  const older = source
    .split("\n")
    .map((line) => (line.includes("|") ? trimCells(line) : line))
    .join("\n");
  return older === source ? undefined : older;
}

/** A `.pmd`'s body in a document of its own, to compare with. */
export async function pmdScratchDoc(source: string): Promise<Y.Doc> {
  const prepared = await pmdAdapter.parse(source);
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
    const source = decodePmd(await readFile(filePath));
    // `&nbsp;` was never lost, so a file without such a character has nothing to put back.
    if (asReadBefore8(source) === undefined) return;
    file = await pmdScratchDoc(source);
    // Tables that read alike are paired in order.
    const byKey = new Map<string, { tables: TableCells[]; next: number }>();
    for (const table of tablesOf(file)) {
      const same = byKey.get(table.key);
      if (same) same.tables.push(table);
      else byKey.set(table.key, { tables: [table], next: 0 });
    }
    withInternal(doc, () => {
      for (const { cells, key } of tablesOf(doc)) {
        const same = byKey.get(key);
        same?.tables[same.next++]?.cells.forEach((cell, k) => refill(cells[k], plain(cell)));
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
