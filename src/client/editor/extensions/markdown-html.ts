import { Extension } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import { ReplaceStep } from "@tiptap/pm/transform";

/**
 * Paragraph-level passthrough attributes for the markdown fidelity pipeline.
 *
 * - `markdownHtml`: a raw HTML block (stored server-side as `paragraph`
 *   carrying the attr, re-emitted as an mdast `html` node). Renders nothing
 *   extra — the paragraph's text IS the HTML source.
 * - `markdownRaw`: verbatim markdown source for a construct Tandem has no
 *   first-class node for (footnote/reference definitions, unknown blocks). See
 *   #981 / ADR-042. Unlike `markdownHtml` it emits `data-markdown-raw` so the
 *   editor.css visibility toggle (`.hide-raw-md [data-markdown-raw]`) has a DOM
 *   hook.
 * - `markdownFrontmatter`: narrows `markdownRaw` to YAML/TOML frontmatter
 *   (#1457) so it can be styled as a metadata block rather than body prose.
 *   Purely presentational — serialization goes through the same path either way.
 *
 * All three must be DECLARED here even though nothing in the editor sets them.
 * An attribute the client schema does not declare is discarded by
 * `computeAttrs` when the PM doc is built from the Y.Doc, and `updateYFragment`
 * then prunes it from the Y.Doc on the next write — so the server's attribute
 * silently disappears on the user's first edit. That is the mechanism that
 * destroyed table alignment (#1448), and it happens before the DOM is involved
 * at all, so no `parseHTML` choice can protect against it.
 *
 * They use `parseHTML: () => null` so the attribute is NEVER reconstructed from
 * pasted/loaded HTML — it is a server-Y.Doc-only attribute. Re-deriving it from
 * the DOM would let pasted content masquerade as raw passthrough and serialize
 * back as un-escaped source, corrupting the document.
 *
 * Splitting a raw line (Enter in a `.pmd` directive marker, an HTML block)
 * leaves one raw half: the other becomes an ordinary paragraph. Otherwise both
 * halves stayed raw, and whatever was typed into the new one saved unescaped,
 * as source the user never meant to write. `keepOnSplit: false` covers Enter
 * at the end; Tiptap's `splitBlock` copies every attribute at the start or
 * middle, so `clearRawOnSplit` below clears the half that is new: the empty
 * one, else the second.
 */
export const MarkdownHtmlExtension = Extension.create({
  name: "markdownHtml",

  addGlobalAttributes() {
    return [
      {
        types: ["paragraph"],
        attributes: {
          markdownHtml: {
            default: null,
            keepOnSplit: false,
            parseHTML: () => null,
            renderHTML: () => ({}),
          },
          markdownRaw: {
            default: null,
            keepOnSplit: false,
            parseHTML: () => null,
            renderHTML: (attrs) => (attrs.markdownRaw ? { "data-markdown-raw": "" } : {}),
          },
          markdownFrontmatter: {
            default: null,
            keepOnSplit: false,
            parseHTML: () => null,
            renderHTML: (attrs) =>
              attrs.markdownFrontmatter ? { "data-markdown-frontmatter": "" } : {},
          },
        },
      },
    ];
  },

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey("clearRawOnSplit"),
        appendTransaction: (trs, _old, state) => clearRawOnSplit(trs, state.doc, state.tr),
      }),
    ];
  },
});

const RAW_ATTRS = ["markdownHtml", "markdownRaw", "markdownFrontmatter"] as const;

function isRaw(node: PmNode | null | undefined): node is PmNode {
  return !!node && node.type.name === "paragraph" && RAW_ATTRS.some((k) => node.attrs[k]);
}

/** A step that splits one textblock in two: an empty range replaced by `</p><p>`. */
function splitAt(step: unknown): number | null {
  if (!(step instanceof ReplaceStep) || step.from !== step.to) return null;
  const { slice } = step;
  return slice.openStart === 1 && slice.openEnd === 1 && slice.content.childCount === 2
    ? step.from
    : null;
}

/** Each split of a raw paragraph, mapped to the final document: the boundary between the halves. */
function splitBoundaries(trs: readonly Transaction[]): number[] {
  const found: number[] = [];
  trs.forEach((tr, t) => {
    tr.steps.forEach((step, i) => {
      const at = splitAt(step);
      if (at === null) return;
      // The boundary sits one past the split point once the step has run.
      let pos = tr.mapping.slice(i + 1).map(at + 1);
      for (const later of trs.slice(t + 1)) pos = later.mapping.map(pos);
      found.push(pos);
    });
  });
  return found;
}

export function clearRawOnSplit(
  trs: readonly Transaction[],
  doc: PmNode,
  tr: Transaction,
): Transaction | null {
  if (!trs.some((t) => t.docChanged)) return null;
  for (const pos of splitBoundaries(trs)) {
    if (pos < 0 || pos > doc.content.size) continue;
    const $pos = doc.resolve(pos);
    const before = $pos.nodeBefore;
    const after = $pos.nodeAfter;
    if (!isRaw(before) || !isRaw(after)) continue;
    const empty = before.content.size === 0;
    const target = empty ? pos - before.nodeSize : pos;
    const node = empty ? before : after;
    const attrs = { ...node.attrs };
    for (const k of RAW_ATTRS) attrs[k] = null;
    tr.setNodeMarkup(target, undefined, attrs);
  }
  return tr.docChanged ? tr : null;
}
