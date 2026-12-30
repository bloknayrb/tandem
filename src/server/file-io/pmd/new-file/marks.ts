/**
 * Bold, italics, and struck text that a `.pmd` cannot hold where they stand:
 * against a letter, such as `[**(new)**](x)er`. A save of the user's own
 * `.pmd` refuses and says where. A copy leaves those words plain and counts it.
 */

import type { Root } from "mdast";
import type { CopyReport } from "../../../../shared/pmd/copy.js";
import { type Leaf, leavesOf, savesAlone, whole, writableMarks } from "../locate.js";
import { count } from "./report.js";

/** The leaves that can't be written, found by halves, so one costs little in a long document. */
function refused(leaves: Leaf[], known = false): Leaf[] {
  if (leaves.length === 0 || (!known && savesAlone(leaves.map(whole)))) return [];
  if (leaves.length === 1) return leaves;
  const half = leaves.length >> 1;
  const first = refused(leaves.slice(0, half));
  // With nothing wrong in the first half, it is in the second.
  return [...first, ...refused(leaves.slice(half), first.length === 0)];
}

/** Takes off, in `tree`, the marks that keep it from being written. */
export function dropBadMarks(tree: Root, report: CopyReport): void {
  for (const leaf of refused(leavesOf(tree.children))) {
    const kept = writableMarks(leaf);
    if (!kept) continue;
    leaf.children.length = 0;
    for (const node of kept) leaf.children.push(node);
    count(report, "mark");
  }
}
