import { Extension } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import {
  type EditorState,
  Plugin,
  PluginKey,
  TextSelection,
  type Transaction,
} from "@tiptap/pm/state";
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
 * makes the new, empty half an ordinary paragraph. Otherwise it stayed raw,
 * and whatever was typed into it saved unescaped, as source the user never
 * meant to write. `keepOnSplit: false` covers Enter at the end; Tiptap copies
 * every attribute at the start (and in a list item, `splitListItem` at any
 * point), so `clearRawOnSplit` below covers those. A split in the middle
 * leaves two halves of existing source, and both stay raw.
 *
 * Backspace or Delete never joins a raw paragraph and an ordinary one that both
 * hold text: the joined block keeps one side's attributes, so the other side's
 * text would save escaped (raw source turned prose) or unescaped (prose turned
 * source). The key moves the caret into the neighbour instead (`rawBoundary`),
 * which in a `.pmd` also shows a drawn table's source.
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

  addKeyboardShortcuts() {
    const stop = (dir: -1 | 1) => () => {
      const to = rawBoundary(this.editor.state, dir);
      if (to === null) return false;
      // Through a command, so the step joins the key's own transaction.
      return this.editor.commands.command(({ tr }) => {
        tr.setSelection(TextSelection.create(tr.doc, to)).scrollIntoView(); // selection-ok: a caret step into the neighbour, on the user's key
        return true;
      });
    };
    return { Backspace: stop(-1), Delete: stop(1) };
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

/**
 * A step that splits a textblock in two, at any depth (`splitBlock` is depth 1,
 * `splitListItem` depth 2): an empty range replaced by `d` closing and `d`
 * opening tokens. Returns the split point and the depth.
 */
function splitAt(step: unknown): { at: number; depth: number } | null {
  if (!(step instanceof ReplaceStep) || step.from !== step.to) return null;
  const { slice } = step;
  const d = slice.openStart;
  return d >= 1 && slice.openEnd === d && slice.content.childCount === 2
    ? { at: step.from, depth: d }
    : null;
}

/** Each split, as the end of the first half's text and the start of the second's, in the final document. */
function splitHalves(trs: readonly Transaction[]): [number, number][] {
  const found: [number, number][] = [];
  trs.forEach((tr, t) => {
    tr.steps.forEach((step, i) => {
      const split = splitAt(step);
      if (!split) return;
      const rest = tr.mapping.slice(i + 1);
      // After the step, the first half's text ends at `at`, the second's starts `2 * depth` later.
      let end = rest.map(split.at, -1);
      let start = rest.map(split.at + 2 * split.depth, 1);
      for (const later of trs.slice(t + 1)) {
        end = later.mapping.map(end, -1);
        start = later.mapping.map(start, 1);
      }
      found.push([end, start]);
    });
  });
  return found;
}

/** The raw paragraph whose text holds `pos`, with its position, or null. */
function rawAt(doc: PmNode, pos: number): { node: PmNode; at: number } | null {
  if (pos < 0 || pos > doc.content.size) return null;
  const $pos = doc.resolve(pos);
  return isRaw($pos.parent) && $pos.depth > 0 ? { node: $pos.parent, at: $pos.before() } : null;
}

/**
 * After a split of a raw paragraph, the half that is new and EMPTY becomes an
 * ordinary paragraph. A half that holds text keeps its raw attributes: that
 * text is existing source (the tail of an HTML block, of a footnote, of a
 * directive line), and saving it as ordinary text would escape it.
 */
export function clearRawOnSplit(
  trs: readonly Transaction[],
  doc: PmNode,
  tr: Transaction,
): Transaction | null {
  if (!trs.some((t) => t.docChanged)) return null;
  for (const [end, start] of splitHalves(trs)) {
    const first = rawAt(doc, end);
    const second = rawAt(doc, start);
    if (!first || !second || first.at === second.at) continue;
    const target =
      first.node.content.size === 0 ? first : second.node.content.size === 0 ? second : null;
    if (!target) continue;
    const attrs = { ...target.node.attrs };
    for (const k of RAW_ATTRS) attrs[k] = null;
    tr.setNodeMarkup(target.at, undefined, attrs);
  }
  return tr.docChanged ? tr : null;
}

/**
 * Where the caret goes instead of a join, when Backspace (`dir` -1, at the start
 * of a paragraph) or Delete (1, at its end) would join it with a sibling
 * paragraph of the other kind, raw against ordinary, both holding text: the
 * near edge of that sibling. Null when the key may do its usual work.
 */
export function rawBoundary(state: EditorState, dir: -1 | 1): number | null {
  const { $from, empty } = state.selection;
  if (!empty || $from.depth === 0) return null;
  const block = $from.parent;
  if (block.type.name !== "paragraph" || block.content.size === 0) return null;
  if ($from.parentOffset !== (dir < 0 ? 0 : block.content.size)) return null;
  const parent = $from.node(-1);
  const k = $from.index(-1) + dir;
  if (k < 0 || k >= parent.childCount) return null;
  const other = parent.child(k);
  if (other.type.name !== "paragraph" || other.content.size === 0) return null;
  if (isRaw(other) === isRaw(block)) return null;
  return dir < 0 ? $from.before() - 1 : $from.after() + 1;
}
