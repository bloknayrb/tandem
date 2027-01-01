/**
 * PMD pipe tables into Tandem's editor (SPEC 3.1, 3.5). The table grammar is
 * `shared/pmd/table.ts`; this is the server's half: Tandem's editor table is
 * GFM-shaped (exactly one header row, no row attributes), so a table that
 * fits becomes an mdast `table`, and any other is carried raw by the caller.
 */
import type { Table, TableCell, TableRow } from "mdast";
import type { InlineResult } from "../../../shared/pmd/inlines.js";
import { alignOf, type PmdTable } from "../../../shared/pmd/table.js";

/** Can Tandem's GFM-shaped editor table hold this table exactly? */
function fitsEditorTable(t: PmdTable): boolean {
  if (t.delimiterAt !== 1 || t.badRows.length > 0) return false;
  const width = t.rows[1].cells.length;
  return t.rows.every((r) => r.attrs === null && r.cells.length === width);
}

/**
 * An mdast table, or null when the caller must carry the table raw. `read` is
 * given only to read its cells as an older version did (`asBefore8`).
 */
export function tableToMdast(t: PmdTable, read?: (cell: string) => InlineResult): Table | null {
  if (!fitsEditorTable(t)) return null;
  const toRow = (k: number): TableRow => ({
    type: "tableRow",
    children: (read ? t.rows[k].cells.map(read) : t.cells[k]).map(
      (c): TableCell => ({ type: "tableCell", children: c.nodes as TableCell["children"] }),
    ),
  });
  return {
    type: "table",
    align: t.rows[1].cells.map(alignOf),
    children: [toRow(0), ...t.rows.slice(2).map((_, k) => toRow(k + 2))],
  };
}
