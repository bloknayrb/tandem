/**
 * Whether a block the writer places is a table, raw or not. Split from
 * write.ts for size.
 */
import type { BlockContent } from "mdast";
import { parseTree } from "./block-parse.js";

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
