import type { Node as PmNode } from "@tiptap/pm/model";
import type { EditorState } from "@tiptap/pm/state";
import { RAW_MARKDOWN_MARK } from "../../../shared/constants";
import { scanMath } from "../../../shared/math/scan";
import { scanWikilinks, type WikilinkSpan } from "../../../shared/wikilink";

/** Where a Markdown document's `[[links]]` are (`wikilink-view.ts` draws them). */

export const isMarkdown = (format: string | undefined) => format === "md";

const NONE: readonly WikilinkSpan[] = [];
const blockCache = new WeakMap<PmNode, readonly WikilinkSpan[]>();

/** The links in one textblock, positions counted from its content's start. */
function blockLinks(block: PmNode): readonly WikilinkSpan[] {
  const cached = blockCache.get(block);
  if (cached) return cached;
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
  let links = text.includes("[[") ? scanWikilinks(text) : NONE;
  if (links.length > 0) {
    const formulas = text.includes("$") ? scanMath(text) : [];
    links = links.filter(
      (l) =>
        runs.every((r) => r.plain || r.to <= l.from || r.from >= l.to) &&
        // `[[_Index_]]` names `_Index_`, which its text in italics no longer says.
        runs.some((r) => r.from <= l.from && r.to >= l.targetTo) &&
        !formulas.some((f) => f.from < l.to && f.to > l.from),
    );
  }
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

/** Are links drawn here? `pmd-view.ts` holds its reveal during a press only where something is. */
export function showsWikilinks(format: string | undefined, state: EditorState): boolean {
  return isMarkdown(format) && wikilinks(state.doc).length > 0;
}
