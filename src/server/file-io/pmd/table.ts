/**
 * PMD pipe tables (SPEC 3.1, 3.5): rows that start and end with a pipe, one
 * delimiter row, one or more header rows above it, and an optional attribute
 * block after the last pipe of any other row.
 *
 * Tandem's editor table is GFM-shaped: exactly one header row, no row
 * attributes. A table that fits becomes an mdast `table`; any other is carried
 * raw by the caller. Cell texts are computed either way, because a comment can
 * quote a passage in any table's cell (SPEC 2.4).
 */
import type { AlignType, PhrasingContent, Table, TableCell, TableRow } from "mdast";
import { attrId, parseAttrBlock } from "../../../shared/pmd/attrs.js";
import { inlineDirectiveIds, parseInlines } from "../../../shared/pmd/inlines.js";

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

function rowAttrId(row: Row): string | undefined {
  if (!row.trailer.startsWith("{")) return undefined;
  const block = parseAttrBlock(row.trailer, 0);
  return block && block.end === row.trailer.length ? attrId(block) : undefined;
}

export function parseTableLines(lines: string[]): PmdTable {
  const rows = lines.map(splitRow);
  // After at least one header row, as `tableStartsAt` (block-parse.ts) finds a table.
  const delimiterAt = rows.findIndex((r, k) => k > 0 && isDelimiterRow(r));
  const htmlRows: number[] = [];
  const cells = rows.flatMap((r, k) => {
    if (k === delimiterAt) return [];
    const parsed = r.cells.map((c) => parseInlines(c.trim()));
    if (parsed.some((c) => c.html.length > 0)) htmlRows.push(k);
    return parsed;
  });
  const cellTexts = cells.map((c) => c.text);
  // Inline directive ids in the cells count whether or not the table renders.
  const ids = [
    ...rows.map(rowAttrId).filter((id): id is string => id !== undefined),
    ...cells.flatMap((c) => inlineDirectiveIds({ children: c.nodes })),
  ];
  return { rows, delimiterAt, cellTexts, ids, htmlRows };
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
function fitsEditorTable(t: PmdTable): boolean {
  if (t.delimiterAt !== 1) return false;
  const width = t.rows[1].cells.length;
  return t.rows.every(
    (r) => r.trailer === "" && r.cells.length === width && !r.cells.some(pipeInCode),
  );
}

/**
 * Does a cell hold a code span with a pipe in it? The editor's code cannot
 * hold one in a table (normalization writes it as text), so such a table is
 * carried raw. A backtick and an escaped pipe elsewhere in the cell are fine.
 */
function pipeInCode(cell: string): boolean {
  if (!cell.includes("`") || !cell.includes("|")) return false;
  const visit = (nodes: PhrasingContent[]): boolean =>
    nodes.some(
      (n) =>
        (n.type === "inlineCode" && n.value.includes("|")) ||
        ("children" in n && visit(n.children as PhrasingContent[])),
    );
  return visit(parseInlines(cell.trim()).nodes);
}

/** An mdast table, or null when the caller must carry the table raw. */
export function tableToMdast(t: PmdTable): Table | null {
  if (!fitsEditorTable(t)) return null;
  const toRow = (r: Row): TableRow => ({
    type: "tableRow",
    children: r.cells.map(
      (c): TableCell => ({
        type: "tableCell",
        children: parseInlines(c.trim()).nodes as TableCell["children"],
      }),
    ),
  });
  return {
    type: "table",
    align: t.rows[1].cells.map(alignOf),
    children: [toRow(t.rows[0]), ...t.rows.slice(2).map(toRow)],
  };
}
