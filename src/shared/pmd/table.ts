/**
 * PMD pipe tables (SPEC 3.1, 3.5): the tables of GitHub Flavored Markdown,
 * written with a pipe at each end of every row. One delimiter row; the row
 * straight above it with its number of cells, and the rows above that one that
 * start and end with a pipe and have as many, are header rows; an optional
 * attribute block after the last pipe of any other row. A row below the
 * delimiter row has one cell per column, padded or cut. A row written without
 * the pipe at its start or its end is read as GitHub Flavored Markdown reads
 * it (the text before the first pipe and after the last are cells, and a line
 * with no pipe is one cell). Such a row, and one written with another number
 * of cells, is `bad-table`.
 *
 * Shared by the server's reader (`file-io/pmd/table.ts`, which turns a table
 * Tandem's editor table can hold into mdast) and the editor's drawing of the
 * tables it can't (`table-view.ts`). Cell texts are computed for every table,
 * because a comment can quote a passage in any table's cell (SPEC 2.4).
 */
import type { AlignType } from "mdast";
import { type AttrBlock, attrId, parseAttrBlock } from "./attrs.js";
import { inlineDirectiveIds, parseInlines } from "./inlines.js";
import { NO_REFS, type RefMap } from "./refs.js";
import { trimBlanks } from "./space.js";

export interface Row {
  /** The cells between pipes, the text before the first pipe of a row with no leading one included. */
  cells: string[];
  /** Text after the last pipe, trimmed: empty, an attribute block, or a last cell. */
  trailer: string;
  /** Does the row start with a pipe? */
  lead: boolean;
  /** Does the row hold a pipe at all? A line with none is one cell. */
  piped: boolean;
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
  /** Everything the cells read (`InlineResult.reads`). */
  reads: string[];
}

const DELIMITER_CELL = /^\s*:?-+:?\s*$/;

function splitRow(text: string): Row {
  // Spaces and tabs only, as GFM trims a row: a no-break space is a cell's text.
  const line = trimBlanks(text);
  const lead = line.startsWith("|");
  const cells: string[] = [];
  let cur = "";
  let piped = lead;
  for (let i = lead ? 1 : 0; i < line.length; i++) {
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
      piped = true;
      continue;
    }
    cur += c;
  }
  return { cells, trailer: trimBlanks(cur), lead, piped };
}

/** A delimiter row: a pipe, and every cell as GitHub counts them dashes (`:--`, `-:`). */
function isDelimiterRow(row: Row): boolean {
  if (!row.piped || isAttrBlock(row.trailer)) return false;
  const cells = cellsOf(row);
  return cells.length > 0 && cells.every((c) => DELIMITER_CELL.test(c));
}

/** Is this line a table's delimiter row, such as `|:--|--:|` or `-- | --`? */
export function isDelimiterLine(line: string): boolean {
  return isDelimiterRow(splitRow(line));
}

/** Does the line hold a pipe that is not escaped (`\|` is a literal one)? */
export function hasPipe(line: string): boolean {
  return splitRow(line).piped;
}

/** Does the row start and end with a pipe (or an attribute block after one)? */
export function isClosedRow(line: string): boolean {
  return isClosed(splitRow(line));
}

/**
 * Text after the last pipe that is not an attribute block: GitHub reads it as
 * a last cell. A line with no pipe is that one cell.
 */
function trailingCell(row: Row): boolean {
  return row.trailer !== "" && (!row.piped || !isAttrBlock(row.trailer));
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

/** The number of cells in a row, as GitHub counts them (an attribute block is none). */
export function rowCellCount(line: string): number {
  return cellsOf(splitRow(line)).length;
}

/** A row's attribute block (after its last pipe), or null. */
export function rowAttrBlock(row: Row): AttrBlock | null {
  // A line with no pipe is one cell (`trailingCell`), never an id.
  if (!row.piped || !row.trailer.startsWith("{")) return null;
  const block = parseAttrBlock(row.trailer, 0);
  return block && block.end === row.trailer.length ? block : null;
}

function rowAttrId(row: Row): string | undefined {
  const block = rowAttrBlock(row);
  return block ? attrId(block) : undefined;
}

/** The delimiter row: the first that has a row with its number of cells straight above it. */
function delimiterOf(rows: Row[]): number {
  return rows.findIndex(
    (r, k) =>
      k > 0 &&
      rows[k - 1].piped &&
      isDelimiterRow(r) &&
      cellsOf(rows[k - 1]).length === cellsOf(r).length,
  );
}

/**
 * Does `text` open with a table: header rows with a pipe, then a delimiter
 * row as wide as the row above it? A cheap test for a raw block, which
 * parses no cell and reads no further than the delimiter row (or the first
 * line that cannot be a header row).
 */
export function opensTable(text: string): boolean {
  const heads: Row[] = [];
  for (let at = 0; at <= text.length; ) {
    const nl = text.indexOf("\n", at);
    const row = splitRow(text.slice(at, nl === -1 ? undefined : nl));
    const above = heads[heads.length - 1];
    if (above && isDelimiterRow(row) && cellsOf(above).length === cellsOf(row).length) {
      // As `headerStart` (block-parse.ts) reads them: header rows above the
      // one next to the delimiter row are closed and as wide.
      const width = cellsOf(row).length;
      return heads.slice(0, -1).every((h) => isClosed(h) && cellsOf(h).length === width);
    }
    if (!row.piped || nl === -1) return false;
    heads.push(row);
    at = nl + 1;
  }
  return false;
}

export function parseTableLines(lines: string[], refs: RefMap = NO_REFS): PmdTable {
  const rows = lines.map(splitRow);
  // `tableStartsAt` (block-parse.ts) starts a table at its first header row.
  const delimiterAt = delimiterOf(rows);
  const width = delimiterAt === -1 ? 0 : cellsOf(rows[delimiterAt]).length;
  const htmlRows: number[] = [];
  const badRows: number[] = [];
  const parse = (c: string) => parseInlines(trimBlanks(c), refs);
  const written = rows.map((r, k) => (k === delimiterAt ? [] : cellsOf(r).map(parse)));
  rows.forEach((r, k) => {
    if (k === delimiterAt) return;
    if (written[k].some((c) => c.html.length > 0)) htmlRows.push(k);
    if (badRow(r, k > delimiterAt && delimiterAt !== -1 ? width : -1, written[k].length)) {
      badRows.push(k);
    }
  });
  if (delimiterAt !== -1 && !isClosed(rows[delimiterAt])) badRows.push(delimiterAt);
  badRows.sort((a, b) => a - b);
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
  const reads = read.flat().flatMap((c) => c.reads);
  // Inline directive ids in the cells count whether or not the table renders,
  // a cut cell's too: it is still written in the file.
  const ids = [
    ...rows.map(rowAttrId).filter((id): id is string => id !== undefined),
    ...written.flat().flatMap((c) => inlineDirectiveIds({ children: c.nodes })),
  ];
  return { rows, delimiterAt, cellTexts, ids, htmlRows, badRows, refsUsed: [...used], reads };
}

function isClosed(row: Row): boolean {
  return row.lead && !trailingCell(row);
}

/** A row not written with a pipe at each end, or (`width` not -1) with another number of cells. */
function badRow(row: Row, width: number, cells: number): boolean {
  return !isClosed(row) || (width !== -1 && cells !== width);
}

/** A delimiter cell's alignment. Trimmed of all that `DELIMITER_CELL` allows around the dashes. */
export function alignOf(cell: string): AlignType {
  const t = cell.trim();
  const left = t.startsWith(":");
  const right = t.endsWith(":");
  if (left && right) return "center";
  if (left) return "left";
  if (right) return "right";
  return null;
}
