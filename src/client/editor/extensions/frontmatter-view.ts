import { Extension } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import {
  type EditorState,
  Plugin,
  PluginKey,
  TextSelection,
  type Transaction,
} from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { findReplaceKey } from "./find-replace";
import { frontmatterBlock, stepBelowFrontmatter } from "./frontmatter-guard";
import { deleteDirection } from "./raw-join-guard";
import { revealFlashPluginKey } from "./reveal-flash";

/**
 * Whether a Markdown note's front matter shows as its own source or, collapsed to
 * nothing, as the list of properties above the editor (`PropertiesPanel.svelte`).
 *
 * The block stays in the document either way; only a decoration hides it, so
 * saving, comments and what the AI reads don't know the difference. It is laid out
 * at no height rather than `display: none`, so a position in it can still be
 * measured. While it is hidden the caret can't be put in it: a selection that
 * would start or end there is moved to the text below. A note with nothing below
 * has no other place for it, so there the block is one empty-looking line: what is
 * typed goes to a new paragraph below, and the delete keys do nothing. Something to look at
 * inside it (a find match, a comment being shown) turns the source on.
 */

export interface FrontmatterViewState {
  /** The user, or something to show in it, asked for the source. */
  asText: boolean;
  /** Goes up by one each time the user asks for a new property from outside the panel. */
  addRequests: number;
}

export type FrontmatterViewMeta = { asText: boolean } | { add: true };

export const frontmatterViewKey = new PluginKey<FrontmatterViewState>("frontmatterView");

export const COLLAPSED_CLASS = "tandem-frontmatter-collapsed";
/** Hidden, but the only place the caret can be. */
export const CARET_CLASS = "tandem-frontmatter-caret";
export const SOURCE_CLASS = "tandem-frontmatter-source";

export interface FrontmatterViewOptions {
  getFormat: () => string | undefined;
}

/** Whether `tr` brings something inside the front matter to the user's attention. */
function shownInside(tr: Transaction, state: EditorState, end: number): boolean {
  const flash = tr.getMeta(revealFlashPluginKey) as { type: string; from: number } | undefined;
  if (flash?.type === "add" && flash.from < end) return true;
  if (!tr.getMeta(findReplaceKey)) return false;
  // Any match, not only the active one: Replace all changes them all.
  const first = findReplaceKey.getState(state)?.matches[0];
  return !!first && first.from < end;
}

/** A key that puts text in, or starts an input method. */
function typesText(e: KeyboardEvent): boolean {
  if (e.ctrlKey || e.metaKey || e.altKey) return false;
  return e.key.length === 1 || e.key === "Dead" || e.keyCode === 229;
}

/** Where the caret goes instead of the hidden block: the first text below it. */
function caretBelow(doc: PmNode, front: PmNode): TextSelection {
  const below = TextSelection.findFrom(doc.resolve(front.nodeSize), 1, true);
  if (below) return below as TextSelection;
  // With nothing below, its very end: what is typed there goes to a new paragraph
  // below it (frontmatter-guard.ts).
  return TextSelection.create(doc, 1 + front.content.size); // selection-ok: a caret
}

/** The selection with neither end in the hidden block, or null when it is fine. */
export function selectionOutside(state: EditorState, front: PmNode): TextSelection | null {
  const { selection, doc } = state;
  if (!(selection instanceof TextSelection) || selection.from >= front.nodeSize) return null;
  const { from, to, anchor } = selection;
  // The whole note, the properties too: Select all, then Delete or Copy.
  if (from <= 1 && to >= doc.content.size - 1 && to > front.nodeSize) return null;
  const caret = caretBelow(doc, front);
  if (to <= caret.from) return selection.eq(caret) ? null : caret;
  return anchor < to
    ? TextSelection.create(doc, caret.from, to) // selection-ok: the user's own selection, cut short
    : TextSelection.create(doc, to, caret.from); // selection-ok: the same, made backwards
}

export const FrontmatterViewExtension = Extension.create<FrontmatterViewOptions>({
  name: "frontmatterView",
  // Ahead of the core keymap, whose delete keys would take the hidden block.
  priority: 1000,

  addOptions() {
    return { getFormat: () => undefined };
  },

  addProseMirrorPlugins() {
    const isMarkdown = () => this.options.getFormat() === "md";
    const hidden = (state: EditorState) => {
      if (!isMarkdown() || frontmatterViewKey.getState(state)?.asText) return null;
      return frontmatterBlock(state.doc);
    };
    return [
      new Plugin<FrontmatterViewState>({
        key: frontmatterViewKey,
        state: {
          init: () => ({ asText: false, addRequests: 0 }),
          apply(tr, value) {
            const meta = tr.getMeta(frontmatterViewKey) as FrontmatterViewMeta | undefined;
            if (meta && "asText" in meta) return { ...value, asText: meta.asText };
            return meta ? { asText: false, addRequests: value.addRequests + 1 } : value;
          },
        },
        // Not in `apply`, which can run before the find plugin has its matches.
        appendTransaction(trs, _old, state) {
          const front = hidden(state);
          if (!front) return null;
          if (trs.some((tr) => shownInside(tr, state, front.node.nodeSize))) {
            return state.tr.setMeta(frontmatterViewKey, { asText: true });
          }
          const selection = selectionOutside(state, front.node);
          return selection ? state.tr.setSelection(selection) : null; // selection-ok: the user's own selection, without its hidden part
        },
        props: {
          handleKeyDown(view, event) {
            const { selection } = view.state;
            const front = view.editable ? hidden(view.state) : null;
            if (!front || !selection.empty || selection.$from.parent !== front.node) return false;
            if (deleteDirection(event) !== 0) return true;
            // First, so that the browser types it where it can be seen.
            const below = typesText(event) ? stepBelowFrontmatter(view.state) : null;
            if (below) view.dispatch(below);
            return false;
          },
          decorations(state) {
            const front = isMarkdown() ? frontmatterBlock(state.doc) : null;
            if (!front) return null;
            const attrs: { class: string; "aria-hidden"?: string } = { class: SOURCE_CLASS };
            if (hidden(state)) {
              const alone = state.doc.childCount === 1;
              attrs.class = alone ? `${COLLAPSED_CLASS} ${CARET_CLASS}` : COLLAPSED_CLASS;
              if (!alone) attrs["aria-hidden"] = "true";
            }
            return DecorationSet.create(state.doc, [
              Decoration.node(0, front.node.nodeSize, attrs),
            ]);
          },
        },
      }),
    ];
  },
});
