/**
 * PMD pipe tables (SPEC 3.1, 3.5): the tables of GitHub Flavored Markdown,
 * written with a pipe at each end of every row. One delimiter row; the rows
 * straight above it with its number of cells are header rows; an optional
 * attribute block after the last pipe of any other row. A row below the
 * delimiter row has one cell per column, padded or cut, and a row written
 * with another number of cells, or not ending with a pipe, is `bad-table`.
 *
 * Tandem's editor table is GFM-shaped: exactly one header row, no row
 * attributes. A table that fits becomes an mdast `table`; any other is carried
 * raw by the caller. Cell texts are computed either way, because a comment can
 * quote a passage in any table's cell (SPEC 2.4).
 */
import type { AlignType, PhrasingContent, Table, TableCell, TableRow } from "mdast";
import { attrId, parseAttrBlock } from "../../../shared/pmd/attrs.js";
import { inlineDirectiveIds, parseInlines } from "../../../shared/pmd/inlines.js";
import { NO_REFS, type RefMap } from "../../../shared/pmd/refs.js";

interface Row {
  cells: string[];
  /** Text after the last pipe, trimmed: empty, or an attribute block. */
  trailer: string;
}

export interface PmdTable {
  rows: Row[];
  /** Index of the delimiter row in `rows`, or -1. */
  delimiterAt: number;
  /** SPEC 2.4 text of every cell, header rows first, delimiter row skipped. */
  cellTexts: string[];
  /** Ids declared by row attribute blocks. */
  ids: string[];
  /** Indexes in `rows` of the rows whose cells hold HTML (which makes a file not valid). */
  htmlRows: number[];
  /** Indexes in `rows` of the rows written with another number of cells, or not ending in a pipe. */
  badRows: number[];
  /** Normalized names that links and images by reference in the cells use. */
  refsUsed: string[];
}

const DELIMITER_CELL = /^\s*:?-+:?\s*$/;

function splitRow(line: string): Row {
  const cells: string[] = [];
  let cur = "";
  for (let i = 1; i < line.length; i++) {
    const c = line[i];
    // A backslash escapes the character after it, so in `\\|` the pipe is a
    // cell boundary and only an unescaped `\|` is a literal pipe.
    if (c === "\\" && i + 1 < line.length) {
      cur += c + line[i + 1];
      i++;
      continue;
    }
    if (c === "|") {
      cells.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  return { cells, trailer: cur.trim() };
}

function isDelimiterRow(row: Row): boolean {
  return (
    row.trailer === "" && row.cells.length > 0 && row.cells.every((c) => DELIMITER_CELL.test(c))
  );
}

/** Is this line a table's delimiter row, such as `|:--|--:|`? */
export function isDelimiterLine(line: string): boolean {
  return line.startsWith("|") && isDelimiterRow(splitRow(line));
}

/** Text after the last pipe that is not an attribute block: GitHub reads it as a last cell. */
function trailingCell(row: Row): boolean {
  return row.trailer !== "" && !isAttrBlock(row.trailer);
}

function isAttrBlock(trailer: string): boolean {
  if (!trailer.startsWith("{")) return false;
  const block = parseAttrBlock(trailer, 0);
  return block !== null && block.end === trailer.length;
}

/** A row's cells as GitHub Flavored Markdown counts them (a trailing text is one). */
function cellsOf(row: Row): string[] {
  return trailingCell(row) ? [...row.cells, row.trailer] : row.cells;
}

/** The number of cells in a row that starts with a pipe. */
export function rowCellCount(line: string): number {
  return cellsOf(splitRow(line)).length;
}

function rowAttrId(row: Row): string | undefined {
  if (!row.trailer.startsWith("{")) return undefined;
  const block = parseAttrBlock(row.trailer, 0);
  return block && block.end === row.trailer.length ? attrId(block) : undefined;
}

/** The delimiter row: the first that has a row with its number of cells straight above it. */
function delimiterOf(rows: Row[]): number {
  return rows.findIndex(
    (r, k) => k > 0 && isDelimiterRow(r) && cellsOf(rows[k - 1]).length === r.cells.length,
  );
}

export function parseTableLines(lines: string[], refs: RefMap = NO_REFS): PmdTable {
  const rows = lines.map(splitRow);
  // `tableStartsAt` (block-parse.ts) starts a table at its first header row.
  const delimiterAt = delimiterOf(rows);
  const width = delimiterAt === -1 ? 0 : rows[delimiterAt].cells.length;
  const htmlRows: number[] = [];
  const badRows: number[] = [];
  const parse = (c: string) => parseInlines(c.trim(), refs);
  const written = rows.map((r, k) => (k === delimiterAt ? [] : cellsOf(r).map(parse)));
  rows.forEach((r, k) => {
    if (k === delimiterAt) return;
    if (written[k].some((c) => c.html.length > 0)) htmlRows.push(k);
    if (trailingCell(r) || (delimiterAt !== -1 && k > delimiterAt && written[k].length !== width)) {
      badRows.push(k);
    }
  });
  // A body row has one cell per column: empty ones after a short row, and
  // the cells of a long row that have no column are not read.
  const read = written.map((cells, k) => {
    if (delimiterAt === -1 || k <= delimiterAt) return cells;
    const out = cells.slice(0, width);
    while (out.length < width) out.push(parse(""));
    return out;
  });
  const cellTexts = read.flat().map((c) => c.text);
  // Only a read cell uses a definition: a cut one is no reference at all.
  const used = new Set(read.flat().flatMap((c) => c.refsUsed));
  // Inline directive ids in the cells count whether or not the table renders,
  // a cut cell's too: it is still written in the file.
  const ids = [
    ...rows.map(rowAttrId).filter((id): id is string => id !== undefined),
    ...written.flat().flatMap((c) => inlineDirectiveIds({ children: c.nodes })),
  ];
  return { rows, delimiterAt, cellTexts, ids, htmlRows, badRows, refsUsed: [...used] };
}

function alignOf(cell: string): AlignType {
  const t = cell.trim();
  const left = t.startsWith(":");
  const right = t.endsWith(":");
  if (left && right) return "center";
  if (left) return "left";
  if (right) return "right";
  return null;
}

/** Can Tandem's GFM-shaped editor table hold this table exactly? */
function fitsEditorTable(t: PmdTable, refs: RefMap): boolean {
  if (t.delimiterAt !== 1) return false;
  const width = t.rows[1].cells.length;
  return t.rows.every(
    (r) =>
      r.trailer === "" && r.cells.length === width && !r.cells.some((c) => pipeInCode(c, refs)),
  );
}

/**
 * Does a cell hold a code span with a pipe in it? The editor's code cannot
 * hold one in a table (normalization writes it as text), so such a table is
 * carried raw. A backtick and an escaped pipe elsewhere in the cell are fine.
 */
function pipeInCode(cell: string, refs: RefMap): boolean {
  if (!cell.includes("`") || !cell.includes("|")) return false;
  const visit = (nodes: PhrasingContent[]): boolean =>
    nodes.some(
      (n) =>
        (n.type === "inlineCode" && n.value.includes("|")) ||
        ("children" in n && visit(n.children as PhrasingContent[])),
    );
  return visit(parseInlines(cell.trim(), refs).nodes);
}

/** An mdast table, or null when the caller must carry the table raw. */
export function tableToMdast(t: PmdTable, refs: RefMap = NO_REFS): Table | null {
  if (!fitsEditorTable(t, refs)) return null;
  const toRow = (r: Row): TableRow => ({
    type: "tableRow",
    children: r.cells.map(
      (c): TableCell => ({
        type: "tableCell",
        children: parseInlines(c.trim(), refs).nodes as TableCell["children"],
      }),
    ),
  });
  return {
    type: "table",
    align: t.rows[1].cells.map(alignOf),
    children: [toRow(t.rows[0]), ...t.rows.slice(2).map(toRow)],
  };
}
