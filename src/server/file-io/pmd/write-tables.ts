/**
 * What a save asks about tables: whether a block the writer places is one, raw or
 * not, and how the file spells its separator line. Split from write.ts for size.
 */
import type { BlockContent, Nodes } from "mdast";
import { trimBlanks } from "../../../shared/pmd/space.js";
import { respells } from "../table-separator.js";
import { parseTree } from "./block-parse.js";
import type { Entry, Mode } from "./pair.js";

/**
 * `lines`, an edited table written afresh, with its separator line as the file spells it
 * while the columns are the same. As text alone: a comment follows the table's first line.
 */
export function withDiskSeparator(lines: string[], e: Entry, mode: Mode): string[] {
  const { node, disk, diskCanon } = e;
  if (mode !== "preserve" || node.type !== "table" || diskCanon?.type !== "table") return lines;
  const kept = trimBlanks(disk?.lines[1]?.text ?? "");
  return respells(kept, lines[1] ?? "") ? [lines[0], kept, ...lines.slice(2)] : lines;
}

/**
 * Drop from `node` what only a `.md` table carries, at every depth. The whole `data` is
 * safe to drop: on a table it holds the separator line and nothing else (`TableData`,
 * `../table-separator.ts`), and no other node's is touched.
 */
export function dropSeparators(node: Nodes): void {
  if (node.type === "table") delete node.data;
  else if ("children" in node) for (const child of node.children) dropSeparators(child);
}

/** A table, or a raw block that reads as one (a table the editor holds as text). */
export function isTableLike(n: BlockContent): boolean {
  if (n.type === "table") return true;
  if (n.type !== "html" || !n.value.includes("|")) return false;
  // Asked many times a save (each pair of blocks, each mode, each read-back).
  let hit = tableLikeCache.get(n.value);
  if (hit === undefined) {
    const first = parseTree(n.value).root.children[0];
    hit = first?.t === "leaf" && first.kind === "table";
    if (tableLikeCache.size >= 64) tableLikeCache.clear();
    tableLikeCache.set(n.value, hit);
  }
  return hit;
}

/** `isTableLike`'s answers by raw text: a node is copied between passes, its text is not. */
const tableLikeCache = new Map<string, boolean>();
