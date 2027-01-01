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
import { type AttrBlock, AttrScan, attrId, attrReads } from "./attrs.js";
import { pastBlanks } from "./inline-spans.js";
import { type InlineResult, parseInlines } from "./inlines.js";
import { NO_REFS, type RefMap } from "./refs.js";
import { isSpaceOrTab, trimEndBy } from "./space.js";

export interface Row {
  /**
   * Each cell's source, without the blanks around it and with `|` for each
   * `\|`, which is read before anything else in it: in a code span and in a
   * target too. Text before the first pipe and after the last is a cell.
   */
  cells: string[];
  /** Where each cell starts in the line, past its blanks. */
  starts: number[];
  /** The attribute block after its last pipe, placed in the line. */
  attrs: AttrBlock | null;
  /** Does it have a pipe that starts it or ends a cell? */
  piped: boolean;
  /** Does it start with a pipe, and end with one or with its attribute block? */
  closed: boolean;
}

export interface PmdTable {
  rows: Row[];
  /** Index of the delimiter row in `rows`, or -1. */
  delimiterAt: number;
  /** Each row's cells as written, parsed; none for the delimiter row. */
  cells: InlineResult[][];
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

const DELIMITER_CELL = /^:?-+:?$/;

/** A cell's source without the backslash its row needs before each `|` in it. */
export const pipesPlain = (source: string): string => source.replaceAll("\\|", "|");

/**
 * Split a line into the cells of a row. A pipe straight after a backslash ends
 * no cell, whatever is before the backslash. Where what follows a pipe that
 * ends a cell is one attribute block to the end of the line, the row ends there.
 */
export function splitRow(text: string): Row {
  const line = trimEndBy(text, isSpaceOrTab);
  const from = pastBlanks(line, 0);
  const lead = line[from] === "|";
  const row: Row = { cells: [], starts: [], attrs: null, piped: lead, closed: false };
  const scan = new AttrScan(line);
  const cell = (start: number, end: number) => {
    const at = pastBlanks(line, start);
    row.starts.push(at);
    row.cells.push(pipesPlain(trimEndBy(line.slice(at, end), isSpaceOrTab)));
  };
  let start = lead ? from + 1 : from;
  for (let k = line.indexOf("|", start); k !== -1; k = line.indexOf("|", k + 1)) {
    if (line[k - 1] === "\\") continue;
    cell(start, k);
    row.piped = true;
    start = k + 1;
    const brace = pastBlanks(line, start);
    if (scan.endOf(brace) === line.length) {
      row.attrs = scan.at(brace);
      row.closed = lead;
      return row;
    }
  }
  if (start < line.length) cell(start, line.length);
  else row.closed = lead && row.cells.length > 0;
  return row;
}

/** A delimiter row: a pipe, and every cell as GitHub counts them dashes (`:--`, `-:`). */
function isDelimiterRow(row: Row): boolean {
  if (!row.piped || row.attrs || row.cells.length === 0) return false;
  return row.cells.every((c) => DELIMITER_CELL.test(c));
}

/** Is this line a table's delimiter row, such as `|:--|--:|` or `-- | --`? */
export function isDelimiterLine(line: string): boolean {
  return /^[-|: \t]*$/.test(line) && isDelimiterRow(splitRow(line));
}

/** The number of cells in a row, as GitHub counts them (an attribute block is none). */
export function rowCellCount(line: string): number {
  return splitRow(line).cells.length;
}

/** Can `row` be a header row further up than that, over a delimiter row of `width` cells? */
const isUpperHeader = (row: Row, width: number): boolean =>
  row.closed && row.cells.length === width;

/** Can `row` be the header row straight above the delimiter row `delimiter`? */
const isHeaderOf = (row: Row, delimiter: Row): boolean =>
  row.piped && row.cells.length === delimiter.cells.length && isDelimiterRow(delimiter);

/** The delimiter row: the first that has a row with its number of cells straight above it. */
function delimiterOf(rows: Row[]): number {
  return rows.findIndex((r, k) => k > 0 && isHeaderOf(rows[k - 1], r));
}

/**
 * The index of the first header row in a run of a paragraph's lines, or -1 when
 * it holds no table, and the index of its delimiter row: the row straight above the first delimiter row that has
 * one, or higher, at the rows above that one that have a pipe at each end and
 * as many cells. A line indented by four columns or more, `deep`, can be a
 * header row there, and is no delimiter row.
 */
export function headerStart(lines: { text: string; deep: boolean }[]): {
  start: number;
  delimiter: number;
} {
  const rows = lines.map((l) => splitRow(l.text));
  const delimiter = rows.findIndex((r, k) => k > 0 && !lines[k].deep && isHeaderOf(rows[k - 1], r));
  let start = Math.max(delimiter - 1, -1);
  while (start > 0 && isUpperHeader(rows[start - 1], rows[delimiter].cells.length)) start--;
  return { start, delimiter };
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
    if (above && isHeaderOf(above, row)) {
      return heads.slice(0, -1).every((h) => isUpperHeader(h, row.cells.length));
    }
    if (!row.piped || nl === -1) return false;
    heads.push(row);
    at = nl + 1;
  }
  return false;
}

export function parseTableLines(lines: string[], refs: RefMap = NO_REFS): PmdTable {
  const rows = lines.map(splitRow);
  // The lines start at the table's first header row (`headerStart`).
  const delimiterAt = delimiterOf(rows);
  const width = delimiterAt === -1 ? 0 : rows[delimiterAt].cells.length;
  const htmlRows: number[] = [];
  const badRows: number[] = [];
  const parse = (c: string) => parseInlines(c, refs);
  const empty = parse("");
  const written = rows.map((r, k) => (k === delimiterAt ? [] : r.cells.map(parse)));
  rows.forEach((r, k) => {
    // Not written with a pipe at each end, or with another number of cells.
    if (!r.closed || (delimiterAt !== -1 && k > delimiterAt && r.cells.length !== width)) {
      badRows.push(k);
    }
  });
  // A body row has one cell per column: empty ones after a short row, and
  // the cells of a long row that have no column are not read.
  const read = written.map((cells, k) => {
    if (delimiterAt === -1 || k <= delimiterAt) return cells;
    const out = cells.slice(0, width);
    while (out.length < width) out.push(empty);
    return out;
  });
  read.forEach((cells, k) => {
    if (cells.some((c) => c.html.length > 0)) htmlRows.push(k);
  });
  const cellTexts = read.flat().map((c) => c.text);
  // Only a read cell uses a definition: a cut one is no reference at all.
  const used = new Set(read.flat().flatMap((c) => c.refsUsed));
  const reads = read.flat().flatMap((c) => c.reads);
  const blocks = rows.flatMap((r) => r.attrs ?? []);
  for (const b of blocks) for (const value of attrReads(b)) reads.push(value);
  // Inline directive ids in the cells count whether or not the table renders,
  // a cut cell's too: it is still written in the file.
  const ids = [...blocks.flatMap((b) => attrId(b) ?? []), ...written.flat().flatMap((c) => c.ids)];
  const refsUsed = [...used];
  return { rows, delimiterAt, cells: written, cellTexts, ids, htmlRows, badRows, refsUsed, reads };
}

/** A delimiter cell's alignment. */
export function alignOf(cell: string): AlignType {
  const left = cell.startsWith(":");
  const right = cell.endsWith(":");
  if (left && right) return "center";
  if (left) return "left";
  if (right) return "right";
  return null;
}
