import { Extension } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import {
  type EditorState,
  Plugin,
  PluginKey,
  TextSelection,
  type Transaction,
} from "@tiptap/pm/state";
import { Decoration, type DecorationSet } from "@tiptap/pm/view";
import { slashCommandPluginKey } from "../slash-menu/extension.js";
import { callouts } from "./callout-items.js";
import { blockDecorations } from "./changed-blocks.js";
import { isRaw } from "./markdown-html.js";
import { paragraphSoftOffsets, softBreakOffsets } from "./soft-offsets.js";

/**
 * Draw a Markdown file's soft line ends as spaces, as every Markdown viewer
 * joins them, so a hand-wrapped paragraph fits the window (Bryan's question,
 * 2026-12-23: what is most intuitive). The text keeps its `\n`, so the file
 * keeps its lines. A `.pmd` draws its own (`pmd-view.ts`).
 */

interface SoftWrapOptions {
  /** Live, not captured: Save As can change a document's format under one editor. */
  getFormat: () => string | undefined;
}

const softWrapKey = new PluginKey<DecorationSet | null>("softWrap");

function collect(doc: PmNode, from: number, to: number): Decoration[] {
  const out: Decoration[] = [];
  const titleEnds = new Set(callouts(doc).map((c) => c.titleTo));
  doc.nodesBetween(from, to, (node, pos) => {
    if (!node.isTextblock) return;
    // A code block, and a block kept as source, show their lines as they are.
    if (node.type.spec.code || isRaw(node)) return false;
    for (const i of softBreakOffsets(node)) {
      const at = pos + 1 + i;
      // A callout's title has a line of its own.
      if (!titleEnds.has(at))
        out.push(Decoration.inline(at, at + 1, { class: "tandem-soft-wrap" }));
    }
    return false;
  });
  return out;
}

/** The user's typing, without the browser's swap of a neighbouring `\n` for a space. */
export function keepLineEnd(
  state: EditorState,
  from: number,
  to: number,
  text: string,
): Transaction | null {
  // Over a selection the replacement is the user's own.
  if (!state.selection.empty || from === to) return null;
  const old = state.doc.textBetween(from, to, "\0", "\0");
  const isSpace = (c: string | undefined) => c === " " || c === "\u00a0";
  let tr: Transaction;
  if (old.startsWith("\n") && isSpace(text[0])) {
    tr = state.tr.insertText(text.slice(1), from + 1, to);
    tr.setSelection(TextSelection.create(tr.doc, from + text.length)); // selection-ok: the caret after the typed text
  } else if (old.endsWith("\n") && isSpace(text.at(-1))) {
    tr = state.tr.insertText(text.slice(0, -1), from, to - 1);
    tr.setSelection(TextSelection.create(tr.doc, from + text.length - 1)); // selection-ok: the caret after the typed text
  } else return null;
  return tr.scrollIntoView();
}

/**
 * The selection with the line end beside it, if that one draws as a space. A break
 * there takes its place: kept, it would be an empty line once the file is read again,
 * and a `.pmd` could not be saved.
 */
export function overLineEnd(
  { selection }: EditorState,
  drawnEnds: (block: PmNode) => number[],
): { from: number; to: number } | null {
  const { $from, $to, from, to } = selection;
  if (!$from.sameParent($to) || !$from.parent.isTextblock) return null;
  if ($from.parent.type.spec.code || isRaw($from.parent)) return null;
  const ends = drawnEnds($from.parent);
  if (ends.includes($to.parentOffset)) return { from, to: to + 1 };
  if (ends.includes($from.parentOffset - 1)) return { from: from - 1, to };
  return null;
}

export const SoftWrapExtension = Extension.create<SoftWrapOptions>({
  name: "softWrap",
  addOptions() {
    return { getFormat: () => undefined };
  },
  addKeyboardShortcuts() {
    const breakOverLineEnd = () => {
      const format = this.options.getFormat();
      const { state, view } = this.editor;
      // The keys are the slash menu's while it is open, and this extension is asked first.
      if (slashCommandPluginKey.getState(state)?.active) return false;
      let range: ReturnType<typeof overLineEnd> = null;
      if (format === "pmd") range = overLineEnd(state, paragraphSoftOffsets);
      // With the setting that shows line ends as they are, one is a line of its own.
      else if (format === "md" && !view.dom.closest(".show-soft-breaks")) {
        const start = state.selection.$from.start();
        const titleEnds = callouts(state.doc).map((c) => c.titleTo - start);
        range = overLineEnd(state, (block) =>
          softBreakOffsets(block).filter((i) => !titleEnds.includes(i)),
        );
      }
      if (!range) return false;
      return this.editor.chain().setTextSelection(range).setHardBreak().run(); // selection-ok: the break replaces it
    };
    return { "Shift-Enter": breakOverLineEnd, "Mod-Enter": breakOverLineEnd };
  },
  addProseMirrorPlugins() {
    const { getFormat } = this.options;
    const isMarkdown = () => getFormat() === "md";
    return [
      new Plugin<DecorationSet | null>({
        key: softWrapKey,
        state: blockDecorations(isMarkdown, collect),
        props: {
          // Typing beside a line end that draws as a space makes the browser
          // rewrite it to a real space; put the line end back. In a .pmd too.
          handleTextInput: (view, from, to, text) => {
            const kept = /^p?md$/.test(getFormat() ?? "")
              ? keepLineEnd(view.state, from, to, text)
              : null;
            if (kept) view.dispatch(kept);
            return kept !== null;
          },
          decorations: (state) => softWrapKey.getState(state),
        },
      }),
    ];
  },
});
