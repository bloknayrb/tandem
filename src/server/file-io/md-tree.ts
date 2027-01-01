/**
 * Tree helpers shared by the markdown parser, its worker and their tests (#2610).
 * Free of value imports so the worker bundle stays the parser alone.
 */

import type { Nodes, Root, Table } from "mdast";

interface TreeNode {
  position?: unknown;
  children?: TreeNode[];
}

/**
 * Delete every node's `position` (nothing downstream of the parse reads it, and
 * it is most of the tree's size on the wire) and return the tree's depth, the
 * root counting as 1. Iterative: a recursive walk overflows on exactly the
 * deep trees whose depth this measures.
 */
export function stripPositionsAndMeasureDepth(root: TreeNode): number {
  let max = 0;
  const stack: Array<[TreeNode, number]> = [[root, 1]];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    const [node, depth] = next;
    delete node.position;
    if (depth > max) max = depth;
    for (const child of node.children ?? []) stack.push([child, depth + 1]);
  }
  return max;
}

/**
 * Note on each table of `root` how `text` spells its separator line, for a save to write
 * again (`table-separator.ts`). Only one with a pipe at each end: a save gives every other
 * row both. In a quote a `>` stands before it. Needs the positions.
 */
export function noteSeparators(root: Root, text: string): void {
  const stack: Nodes[] = [root];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (node.type === "table") {
      const line = lineAfter(text, node.children[0]?.position?.end.offset);
      const separator = /^[ \t>]*(\|[ \t|:-]*\|)[ \t]*$/.exec(line)?.[1];
      if (separator) node.data = { ...node.data, separator };
    } else if ("children" in node) {
      for (const child of node.children) stack.push(child);
    }
  }
}

/** The line under the one `offset` is in. Not by splitting the text, once for every table. */
function lineAfter(text: string, offset: number | undefined): string {
  if (offset === undefined) return "";
  const from = text.indexOf("\n", offset) + 1;
  if (from === 0) return "";
  const end = text.indexOf("\n", from);
  return text.slice(from, end === -1 ? undefined : end).replace(/\r$/, "");
}

/**
 * Empty cells one parse may add. A wide header over many one-cell rows would
 * otherwise turn a small file into millions of cells.
 */
export const MAX_ADDED_CELLS = 10_000;

/**
 * Give every table row as many cells as its table's widest row, by adding empty
 * ones at the END of the short rows (#2362). GFM reads a missing cell as empty,
 * so this changes nothing on disk.
 *
 * The editor needs it: prosemirror-tables repairs an uneven table as soon as a
 * tab shows it, which marked a file nobody had edited as unsaved, and where two
 * rows in a row are short by the same amount it adds the cells at the START of
 * the rows, which moves their values into other columns.
 *
 * Tables past `max` stay as they are, whole: the editor repairs those as before.
 * Iterative, for the reason `stripPositionsAndMeasureDepth` is.
 */
export function squareTables(root: Root, max = MAX_ADDED_CELLS): void {
  let left = max;
  const stack: TreeNode[] = [root as TreeNode];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if ((node as { type?: string }).type === "table") {
      left -= squareTable(node as unknown as Table, left);
      continue;
    }
    // Reversed, so that the budget goes to the document's first tables.
    for (let i = (node.children?.length ?? 0) - 1; i >= 0; i--) {
      stack.push((node.children as TreeNode[])[i]);
    }
  }
}

/** Square one table if that takes at most `budget` cells; returns how many it added. */
function squareTable(table: Table, budget: number): number {
  const rows = table.children;
  const width = rows.reduce((widest, row) => Math.max(widest, row.children.length), 0);
  const missing = rows.reduce((sum, row) => sum + width - row.children.length, 0);
  if (missing > budget) return 0;
  for (const row of rows) {
    while (row.children.length < width) row.children.push({ type: "tableCell", children: [] });
  }
  // A header that was the short row brings columns the alignment row did not name.
  const align = (table.align ??= []);
  while (align.length < width) align.push(null);
  return missing;
}
