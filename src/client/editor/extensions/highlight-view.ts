import { Extension } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import type { EditorState, Transaction } from "@tiptap/pm/state";
import { Decoration } from "@tiptap/pm/view";
import { type HighlightSpan, NO_SIGN, scanHighlights } from "../../../shared/highlight-mark";
import { hiddenEnds } from "./hidden-ends";
import { isRaw, isVerbatim } from "./markdown-html";
import { inlineItems } from "./math-items";
import { documentSpans } from "./text-spans";
import { isMarkdown } from "./wikilink-items";

/** One block's text, with nothing that could be a sign in what is code, a formula, or kept as written. */
function signText(block: PmNode): string {
  // Frontmatter has links, and no marks.
  if (isRaw(block)) return "";
  let text = "";
  block.forEach((child) => {
    const own = !child.isText || isVerbatim(child);
    const isBreak = child.type.name === "hardBreak";
    text += own ? (isBreak ? "\n" : NO_SIGN).repeat(child.nodeSize) : child.text;
  });
  if (!text.includes("==")) return "";
  for (const { from, to } of inlineItems(block)) {
    text = text.slice(0, from) + NO_SIGN.repeat(to - from) + text.slice(to);
  }
  return text;
}

/** Every `==marked==` part of a document, in order. */
export const highlights = documentSpans<HighlightSpan>((block) => scanHighlights(signText(block)));

/**
 * A class and a color and no more: where a link or a comment is in the same words,
 * one element has the attributes of both, and the last to name one has it.
 */
const markFrom = (from: number, to: number, { color }: HighlightSpan) => [
  Decoration.inline(from, to, { class: "md-mark", "data-mark": color }),
];

/**
 * Marks the selected words, or takes the signs off the ones the selection is in. The
 * editor's own highlight, which the key had, is in no file: a save lost it.
 */
function toggleHighlight(state: EditorState): Transaction | null {
  const { from, to, $from, $to } = state.selection;
  const held = highlights(state.doc).find((h) => from >= h.from && to <= h.to);
  if (held) return state.tr.delete(held.shownTo, held.to).delete(held.from, held.shownFrom);
  const text = state.doc.textBetween(from, to, "\n", "\n");
  if (text.trim() === "" || !$from.sameParent($to)) return null;
  // A sign with a space on its inner side is no sign.
  const start = from + (text.length - text.trimStart().length);
  const end = to - (text.length - text.trimEnd().length);
  const tr = state.tr.insertText("==", end).insertText("==", start);
  return highlights(tr.doc).some((h) => h.from === start) ? tr : null;
}

/** Draws the `==marked==` words of a Markdown document, without their signs (`hidden-ends.ts`). */
export const HighlightViewExtension = Extension.create<{ getFormat: () => string | undefined }>({
  name: "highlightView",
  addOptions() {
    return { getFormat: () => undefined };
  },
  // Before the highlight mark's own.
  priority: 1000,
  addKeyboardShortcuts() {
    return {
      "Mod-Shift-h": ({ editor }) => {
        if (!isMarkdown(this.options.getFormat())) return false;
        const tr = toggleHighlight(editor.state);
        if (tr) editor.view.dispatch(tr);
        return true;
      },
    };
  },
  addProseMirrorPlugins() {
    const { editor, options } = this;
    return [
      hiddenEnds({
        name: "highlightView",
        active: () => isMarkdown(options.getFormat()),
        editable: () => editor.isEditable,
        spans: highlights,
        drawn: (h) => markFrom(h.shownFrom, h.shownTo, h),
        source: (h) => markFrom(h.from, h.to, h),
      }),
    ];
  },
});
