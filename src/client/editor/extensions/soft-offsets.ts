/** Where a block's soft line ends are: a `\n` the editor draws as a space. */

import type { Node as PmNode } from "@tiptap/pm/model";
import { RAW_MARKDOWN_MARK } from "../../../shared/constants";

/**
 * The soft line ends `pmd-view.ts` draws as spaces (`.pmd-soft`): a paragraph's
 * only. Page editing (`layout-decorations.ts`) admits a `\n` between two words
 * only at these offsets, where the span makes it a space.
 */
export function paragraphSoftOffsets(block: PmNode): number[] {
  return block.type.name === "paragraph" ? softBreakOffsets(block) : [];
}

/** A soft line end draws as a space, as LAYOUT 6.1 joins the lines; the text keeps its `\n`. */
export function softBreakOffsets(block: PmNode): number[] {
  const out: number[] = [];
  block.forEach((child, offset) => {
    if (!child.isText) return;
    if (child.marks.some((mk) => mk.type.name === "code" || mk.type.name === RAW_MARKDOWN_MARK))
      return;
    const s = child.text ?? "";
    for (let i = s.indexOf("\n"); i !== -1; i = s.indexOf("\n", i + 1)) out.push(offset + i);
  });
  return out;
}
