/**
 * A raw table block of a `.pmd` as the editor draws it (pmd-render PR B):
 * the tables Tandem's GFM editor table can't hold (a `::: table` directive,
 * several header rows, row attributes, joined cells) reach the editor as one
 * raw paragraph whose text is the source lines joined by `\n`. This reads
 * that text into rows and cells, or answers null, and the table stays source.
 *
 * Pure and shared, so it is tested apart from the drawing. Never throws; any
 * shape it can't read exactly (SPEC 3.5) is null, never a guess.
 */
import { type AttrBlock, attrId, attrValue, parseAttrBlock } from "./attrs.js";
import {
  atxOf,
  fenceOpenOf,
  isCloserLine,
  isDirectiveOpen,
  isLeafDirective,
  isRule,
  listMarkerOf,
  setextLevel,
  unindented,
} from "./block-starts.js";
import { htmlBlockStart } from "./html.js";
import { OBJECT_CHAR, parseInlines } from "./inlines.js";
import { isBlank, isSpaceOrTab, trimBlanks, trimStartBy } from "./space.js";
import {
  alignOf,
  isDelimiterLine,
  parseTableLines,
  type Row,
  rowAttrBlock,
  rowCellCount,
} from "./table.js";

export type CellAlign = "left" | "right" | "center" | null;

export interface TableCellView {
  /** SPEC 2.4 text: what is drawn (no inline formatting in this PR). */
  text: string;
  header: boolean;
  scope?: "col" | "row" | "colgroup" | "rowgroup";
  colspan: number;
  rowspan: number;
  align: CellAlign;
  /** Column index, for the column's classes and number type. */
  col: number;
  /** For a body cell of a number column: the cell as written, for `formatNumber`. */
  numberRaw?: string;
  decimals?: number;
  /** Offset of the cell's text in the block's text: a click puts the caret there. */
  at: number;
}

export interface TableRowView {
  cells: TableCellView[];
  /** The row attribute block's id: a link target while the table is drawn. */
  id?: string;
  classes: string[];
}

export interface TableColumnView {
  classes: string[];
  type?: string;
  decimals: number;
}

export interface TableView {
  id?: string;
  classes: string[];
  caption?: string;
  captionSide: "top" | "bottom";
  head: TableRowView[];
  body: TableRowView[];
  columns: TableColumnView[];
}

/** Bigger tables stay source: drawing them would cost every rebuild. */
export const MAX_TABLE_COLUMNS = 200;
export const MAX_TABLE_ROWS = 5000;
export const MAX_TABLE_CELLS = 20_000;

/**
 * The caps checked before the parse, which reads every cell's inlines: the line
 * count, and the delimiter row's width times it. Cheap (one split per line at
 * most), so a huge table costs a keystroke in it nothing.
 */
function tooBig(lines: string[]): boolean {
  if (lines.length - 1 > MAX_TABLE_ROWS) return true;
  // Any one row, and all of them, short enough in pipes: an escaped pipe counts too,
  // so the bounds are doubled; a row of the wrong width is refused after the parse.
  let pipes = 0;
  for (const line of lines) {
    let n = 0;
    for (let i = line.indexOf("|"); i !== -1; i = line.indexOf("|", i + 1)) n++;
    if (n > 2 * (MAX_TABLE_COLUMNS + 1)) return true;
    pipes += n;
  }
  if (pipes > 2 * (MAX_TABLE_CELLS + lines.length)) return true;
  const d = lines.findIndex(isDelimiterLine);
  return d >= 0 && overCaps(rowCellCount(lines[d]), lines.length - 1);
}

/** The caption's text, or null when it holds HTML (invalid, SPEC 4, as in a cell). */
function captionText(lines: string[]): string | null {
  const read = parseInlines(trimBlanks(lines.join(" ")));
  return read.html.length > 0 ? null : read.text;
}

/**
 * Text a drawn cell can't show as written keeps the table as source:
 * - bracketed text may be a link by reference (`[Acme][acme]`, `[acme]`), which
 *   only the body's definitions resolve, and the editor has none;
 * - an object (a form field, check, choice, page reference or image) reads as
 *   OBJECT_CHAR in passage text (SPEC 2.4), which would draw as a box.
 */
function cannotDraw(texts: string[]): boolean {
  // Linear: a regular expression here backtracks on a long run of `[`.
  return texts.some((c) => {
    if (c.includes(OBJECT_CHAR)) return true;
    const open = c.indexOf("[");
    return open !== -1 && c.indexOf("]", open) !== -1;
  });
}

/** Every row the delimiter's width, and the table inside the caps. */
function evenRows(rows: Row[], width: number): boolean {
  return !overCaps(width, rows.length) && rows.every((r) => r.cells.length === width);
}

function overCaps(width: number, rows: number): boolean {
  return width > MAX_TABLE_COLUMNS || rows > MAX_TABLE_ROWS || width * rows > MAX_TABLE_CELLS;
}

interface Frame {
  /** The table directive's opener block, or null for a bare table. */
  opener: AttrBlock | null;
  columns: AttrBlock[];
  tableLines: string[];
  /** Offset in the block's text of each table line. */
  tableAt: number[];
  caption: string[];
  captionSide: "top" | "bottom";
}

/** The block's text as a table to draw, or null to leave it as source. */
export function readTableBlock(text: string): TableView | null {
  const frame = frameOf(text);
  if (!frame || tooBig(frame.tableLines)) return null;
  const t = parseTableLines(frame.tableLines);
  const d = t.delimiterAt;
  if (d < 1 || t.badRows.length > 0 || t.htmlRows.length > 0) return null;
  const caption = captionText(frame.caption);
  if (caption === null || cannotDraw([...t.cellTexts, caption])) return null;
  const width = t.rows[d].cells.length;
  const rows = t.rows.filter((_, k) => k !== d);
  if (!evenRows(rows, width)) return null;
  const columns = columnsOf(frame.columns, width);
  if (!columns) return null;
  const headerCols = headerColumns(frame.opener, width);
  if (headerCols === null) return null;
  const align = t.rows[d].cells.map(alignOf) as CellAlign[];
  const lines = frame.tableLines.filter((_, k) => k !== d);
  const at = frame.tableAt.filter((_, k) => k !== d);
  const grid = rows.map((r, k) =>
    cellsOf(r, lines[k], at[k], t.cellTexts.slice(k * width, (k + 1) * width)),
  );
  const spans = frame.opener ? joins(grid, d, width) : noJoins(grid);
  if (!spans) return null;
  const views = rows.map((r, k) => rowView(r, k, grid[k], spans, d, headerCols, align, columns));
  return {
    ...(frame.opener ? openerFacts(frame.opener) : { classes: [] }),
    ...(caption ? { caption } : {}),
    captionSide: frame.captionSide,
    head: views.slice(0, d),
    body: views.slice(d),
    columns,
  };
}

// -- Frame ----------------------------------------------------------------------

const OPEN_INDENT = /^ {0,3}/;

/** Split the block into directive lines, caption and table, or null. */
function frameOf(text: string): Frame | null {
  const raw = text.split("\n");
  const indent = OPEN_INDENT.exec(raw[0])?.[0].length ?? 0;
  const lines: { text: string; at: number }[] = [];
  let offset = 0;
  for (const line of raw) {
    // Every line de-indented by the first line's indentation, or it isn't one table.
    const blank = isBlank(line);
    if (!blank && !isBlank(line.slice(0, indent))) return null;
    lines.push({ text: blank ? "" : line.slice(indent), at: offset + (blank ? 0 : indent) });
    offset += line.length + 1;
  }
  const open = isDirectiveOpen(lines[0].text);
  if (!open) return bareFrame(lines);
  if (open[1] !== "table") return null;
  return directiveFrame(lines, open[2]);
}

function bareFrame(lines: { text: string; at: number }[]): Frame | null {
  if (!lines.every((l) => l.text.startsWith("|"))) return null;
  return {
    opener: null,
    columns: [],
    tableLines: lines.map((l) => l.text),
    tableAt: lines.map((l) => l.at),
    caption: [],
    captionSide: "bottom",
  };
}

function directiveFrame(lines: { text: string; at: number }[], attrs?: string): Frame | null {
  const opener = attrs === undefined ? EMPTY_ATTRS : parseAttrBlock(attrs, 0);
  if (!opener) return null;
  let end = lines.length - 1;
  while (end > 0 && lines[end].text === "") end--;
  if (end < 1 || !isCloserLine(lines[end].text)) return null;
  const frame: Frame = {
    opener,
    columns: [],
    tableLines: [],
    tableAt: [],
    caption: [],
    captionSide: "bottom",
  };
  // Column lines, then a caption or the table, then a caption if none came first.
  const walk: Walk = { stage: "columns", paragraphs: 0, inCaption: false };
  for (let k = 1; k < end; k++) {
    if (!frameLine(frame, walk, lines[k].text, lines[k].at)) return null;
  }
  return frame.tableLines.length === 0 ? null : frame;
}

interface Walk {
  stage: "columns" | "before" | "table" | "after";
  paragraphs: number;
  inCaption: boolean;
}

/** A `:: column {…}` line: only before the caption and the table. */
function columnLine(frame: Frame, w: Walk, leaf: RegExpMatchArray): boolean {
  if (w.stage !== "columns" || leaf[1] !== "column") return false;
  const block = leaf[2] === undefined ? EMPTY_ATTRS : parseAttrBlock(leaf[2], 0);
  if (!block) return false;
  frame.columns.push(block);
  return true;
}

/** A table line: the table is one run of them, after a caption only if a blank line ends it. */
function tableLine(frame: Frame, w: Walk, text: string, at: number): boolean {
  if (w.stage === "after" || (w.inCaption && w.stage === "before")) return false;
  if (w.stage === "before") frame.captionSide = "top";
  w.stage = "table";
  frame.tableLines.push(text);
  frame.tableAt.push(at);
  return true;
}

/**
 * A line the body's reader would start some other block with: a caption is one
 * plain paragraph, never a guess at one (an indented pipe row, a heading, a list
 * item, a quote, a fence, HTML, a rule, a setext underline, a directive).
 */
function startsOtherBlock(text: string): boolean {
  if (isDirectiveOpen(text) || isCloserLine(text)) return true;
  const t = unindented(text);
  if (t === null || t !== text) return true;
  return (
    t.startsWith(">") ||
    atxOf(t) !== null ||
    isRule(t) ||
    setextLevel(t) !== 0 ||
    fenceOpenOf(t) !== null ||
    listMarkerOf(t) !== null ||
    htmlBlockStart(t, true) !== 0
  );
}

/** One line inside a `::: table` directive, into `frame`; false when it can't be there. */
function frameLine(frame: Frame, w: Walk, text: string, at: number): boolean {
  if (text === "") {
    w.inCaption = false;
    if (w.stage === "table") w.stage = "after";
    return true;
  }
  const leaf = isLeafDirective(text);
  if (leaf) return columnLine(frame, w, leaf);
  if (text.startsWith("|")) return tableLine(frame, w, text, at);
  if (w.stage === "table" || startsOtherBlock(text)) return false;
  // A caption is one paragraph, before the table or after it.
  if (!w.inCaption && ++w.paragraphs > 1) return false;
  w.inCaption = true;
  if (w.stage === "columns") w.stage = "before";
  frame.caption.push(trimBlanks(text));
  return true;
}

const EMPTY_ATTRS: AttrBlock = { items: [], start: 0, end: 0 };

function openerFacts(opener: AttrBlock): { id?: string; classes: string[] } {
  const id = attrId(opener);
  return { ...(id ? { id } : {}), classes: classesOf(opener) };
}

function classesOf(block: AttrBlock): string[] {
  return block.items.filter((x) => x.kind === "class").map((x) => x.key);
}

/** `header-columns=N`, or null when it is not a whole number within the width. */
function headerColumns(opener: AttrBlock | null, width: number): number | null {
  const v = opener ? attrValue(opener, "header-columns") : undefined;
  if (v === undefined) return 0;
  if (!/^(0|[1-9][0-9]{0,2})$/.test(v)) return null;
  const n = Number(v);
  return n <= width ? n : null;
}

/** One entry per column, or null when the column lines don't match the width. */
function columnsOf(lines: AttrBlock[], width: number): TableColumnView[] | null {
  if (lines.length === 0)
    return Array.from({ length: width }, () => ({ classes: [], decimals: 0 }));
  if (lines.length !== width) return null;
  const out: TableColumnView[] = [];
  for (const b of lines) {
    const type = attrValue(b, "type");
    const dec = attrValue(b, "decimals");
    if (dec !== undefined && !/^(0|[1-9][0-9]?)$/.test(dec)) return null;
    out.push({ classes: classesOf(b), ...(type ? { type } : {}), decimals: Number(dec ?? 0) });
  }
  return out;
}

// -- Cells ----------------------------------------------------------------------

interface RawCell {
  raw: string;
  text: string;
  at: number;
}

/** Each cell's trimmed source, text and offset in the block's text. */
function cellsOf(row: Row, line: string, lineAt: number, texts: string[]): RawCell[] {
  const starts = cellStarts(line);
  return row.cells.map((c, i) => {
    const lead = c.length - trimStartBy(c, isSpaceOrTab).length;
    const raw = trimBlanks(c);
    return { raw, text: shownText(raw, texts[i] ?? ""), at: lineAt + (starts[i] ?? 0) + lead };
  });
}

/**
 * A cell's text as drawn. A `\|` is a pipe in the cell, read before the inlines
 * (GFM 4.10), so one inside a code span shows as `|`, not `\|`.
 */
function shownText(raw: string, text: string): string {
  return raw.includes("\\|") ? parseInlines(raw.replace(/\\\|/g, "|")).text : text;
}

/** Offsets in `line` where each cell's source starts (just past its pipe). */
function cellStarts(line: string): number[] {
  const out = [1];
  for (let i = 1; i < line.length; i++) {
    if (line[i] === "\\") i++;
    else if (line[i] === "|") out.push(i + 1);
  }
  return out;
}

interface Spans {
  /** Per place: the row and column of the cell it belongs to. */
  owner: [number, number][][];
  /** Per drawn cell (top-left of its span): its colspan and rowspan. */
  size: Map<string, [number, number]>;
}

function noJoins(grid: RawCell[][]): Spans {
  const size = new Map<string, [number, number]>();
  grid.forEach((r, i) => {
    r.forEach((_, j) => size.set(`${i},${j}`, [1, 1]));
  });
  return { owner: grid.map((r, i) => r.map((_, j) => [i, j] as [number, number])), size };
}

/**
 * SPEC 3.5's joins inside a table directive: a cell that is exactly `<` joins
 * the cell to its left, `^` the cell above. Null for a shape that is not a
 * set of rectangles, a `<` first in its row, or a `^` in the first header row
 * or the first body row (no span crosses the header's edge).
 */
function joins(grid: RawCell[][], headRows: number, width: number): Spans | null {
  const owner: [number, number][][] = [];
  for (let i = 0; i < grid.length; i++) {
    owner.push([]);
    for (let j = 0; j < width; j++) {
      const raw = grid[i][j].raw;
      if (raw === "<") {
        if (j === 0) return null;
        owner[i].push(owner[i][j - 1]);
      } else if (raw === "^") {
        if (i === 0 || i === headRows) return null;
        owner[i].push(owner[i - 1][j]);
      } else owner[i].push([i, j]);
    }
  }
  const box = new Map<string, { r0: number; c0: number; r1: number; c1: number; n: number }>();
  owner.forEach((r, i) => {
    r.forEach(([oi, oj], j) => {
      const key = `${oi},${oj}`;
      const b = box.get(key) ?? { r0: i, c0: j, r1: i, c1: j, n: 0 };
      b.r0 = Math.min(b.r0, i);
      b.c0 = Math.min(b.c0, j);
      b.r1 = Math.max(b.r1, i);
      b.c1 = Math.max(b.c1, j);
      b.n++;
      box.set(key, b);
    });
  });
  const size = new Map<string, [number, number]>();
  for (const [key, b] of box) {
    const [oi, oj] = key.split(",").map(Number);
    const rows = b.r1 - b.r0 + 1;
    const cols = b.c1 - b.c0 + 1;
    if (b.r0 !== oi || b.c0 !== oj || rows * cols !== b.n) return null;
    if (oi < headRows && b.r1 >= headRows) return null;
    size.set(key, [cols, rows]);
  }
  return { owner, size };
}

function rowView(
  row: Row,
  i: number,
  cells: RawCell[],
  spans: Spans,
  headRows: number,
  headerCols: number,
  align: CellAlign[],
  columns: TableColumnView[],
): TableRowView {
  const head = i < headRows;
  const out: TableCellView[] = [];
  cells.forEach((c, j) => {
    const span = spans.size.get(`${i},${j}`);
    if (!span) return; // a joined place
    const [colspan, rowspan] = span;
    const header = head || j < headerCols;
    const cell: TableCellView = {
      text: c.text,
      header,
      colspan,
      rowspan,
      align: align[j],
      col: j,
      at: c.at,
    };
    if (head) cell.scope = colspan > 1 ? "colgroup" : "col";
    else if (header) cell.scope = rowspan > 1 ? "rowgroup" : "row";
    const column = columns[j];
    if (!header && column.type === "number" && colspan === 1 && rowspan === 1) {
      cell.numberRaw = c.raw;
      cell.decimals = column.decimals;
    }
    out.push(cell);
  });
  const block = rowAttrBlock(row);
  const id = block ? attrId(block) : undefined;
  return { cells: out, ...(id ? { id } : {}), classes: block ? classesOf(block) : [] };
}
