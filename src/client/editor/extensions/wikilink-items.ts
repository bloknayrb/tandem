import type { Node as PmNode } from "@tiptap/pm/model";
import { scanWikilinks, type WikilinkSpan } from "../../../shared/wikilink";
import { isPlainRun } from "./markdown-html";
import { inlineItems } from "./math-items";
import { documentSpans } from "./text-spans";

/** Where a Markdown document's `[[links]]` are (`wikilink-view.ts` draws them). */

export const isMarkdown = (format: string | undefined) => format === "md";

/**
 * What `scan` finds in one textblock's text, positions counted from its
 * content's start. Not in code, a link, a formula, or Markdown kept as written.
 */
export function inPlainText<S extends { from: number; to: number; targetTo: number }>(
  block: PmNode,
  scan: (text: string) => S[],
): S[] {
  const runs: { from: number; to: number; plain: boolean }[] = [];
  let text = "";
  block.forEach((child, offset) => {
    // A line break ends a link, and so does anything that isn't text.
    text += child.text ?? "\n".repeat(child.nodeSize);
    runs.push({ from: offset, to: offset + child.nodeSize, plain: isPlainRun(child) });
  });
  const found = scan(text);
  if (found.length === 0) return found;
  const formulas = inlineItems(block);
  return found.filter(
    (l) =>
      runs.every((r) => r.plain || r.to <= l.from || r.from >= l.to) &&
      // `[[_Index_]]` names `_Index_`, which its text in italics no longer says.
      runs.some((r) => r.from <= l.from && r.to >= l.targetTo) &&
      !formulas.some((f) => f.from < l.to && f.to > l.from),
  );
}

/** Every link of a document, in order. */
export const wikilinks = documentSpans<WikilinkSpan>((block) => inPlainText(block, scanWikilinks));

/** The link that holds all of `range`, its brackets included. */
export const wikilinkAt = (doc: PmNode, range: { from: number; to: number }) =>
  wikilinks(doc).find((l) => range.from >= l.from && range.to <= l.to);
