import type { Node as PmNode } from "@tiptap/pm/model";
import { RAW_MARKDOWN_MARK } from "../../../shared/constants";
import { scanWikilinks, type WikilinkSpan } from "../../../shared/wikilink";
import { inlineItems } from "./math-items";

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
    const plain = !child.marks.some((m) =>
      ["code", "link", RAW_MARKDOWN_MARK].includes(m.type.name),
    );
    runs.push({ from: offset, to: offset + child.nodeSize, plain });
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

const NONE: readonly WikilinkSpan[] = [];
const blockCache = new WeakMap<PmNode, readonly WikilinkSpan[]>();

/** The links in one textblock. */
function blockLinks(block: PmNode): readonly WikilinkSpan[] {
  const cached = blockCache.get(block);
  if (cached) return cached;
  const found = inPlainText(block, scanWikilinks);
  const links = found.length > 0 ? found : NONE;
  blockCache.set(block, links);
  return links;
}

const docCache = new WeakMap<PmNode, readonly WikilinkSpan[]>();

/** Every link of `doc`, in order. */
export function wikilinks(doc: PmNode): readonly WikilinkSpan[] {
  const cached = docCache.get(doc);
  if (cached) return cached;
  const links: WikilinkSpan[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    if (!node.type.spec.code && !node.attrs.markdownHtml && !node.attrs.markdownRaw) {
      const at = pos + 1;
      for (const l of blockLinks(node)) {
        links.push({
          from: at + l.from,
          to: at + l.to,
          shownFrom: at + l.shownFrom,
          shownTo: at + l.shownTo,
          targetTo: at + l.targetTo,
          target: l.target,
        });
      }
    }
    return false;
  });
  docCache.set(doc, links);
  return links;
}

/** The link that holds all of `range`, its brackets included. */
export const wikilinkAt = (doc: PmNode, range: { from: number; to: number }) =>
  wikilinks(doc).find((l) => range.from >= l.from && range.to <= l.to);
