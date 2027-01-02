import { Extension } from "@tiptap/core";
import { splitBlock } from "@tiptap/pm/commands";
import { Plugin, PluginKey, Selection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import type * as Y from "yjs";
import { isBlankFragment } from "../../hooks/scratchpad-recovery";
import { awaitsFirstSync, onFirstSync } from "../first-sync";
import { redraw } from "./raw-join-guard";

/**
 * Nothing the user does reaches a document before its content has arrived: Yjs
 * would keep it as a new paragraph beside that content, in the user's file.
 *
 * What was typed meanwhile is put in once the document turns out to be blank (a
 * new scratchpad, typed into at once). In one with content it is dropped: the
 * user could not see where it would go.
 *
 * Only while the shared document is still empty. The content is drawn just
 * before the first sync is reported, and what plugins add to it then must pass.
 */
export const FirstSyncGuardExtension = Extension.create<{ ydoc: Y.Doc | null }>({
  name: "firstSyncGuard",
  // Ahead of the core keymap, whose Enter would be refused without a trace.
  priority: 1001,

  addOptions() {
    return { ydoc: null };
  },

  addProseMirrorPlugins() {
    const { ydoc } = this.options;
    if (!ydoc) return [];
    const fragment = ydoc.getXmlFragment("default");
    const holding = () => awaitsFirstSync(ydoc) && fragment.length === 0;
    let current: EditorView | null = null;
    /** What was typed, with "\n" for Enter. */
    let typed = "";
    return [
      new Plugin({
        key: new PluginKey("firstSyncGuard"),
        view(view) {
          current = view;
          const stop = onFirstSync(ydoc, () => {
            const text = typed;
            typed = "";
            if (text !== "" && !view.isDestroyed && isBlankFragment(fragment)) replay(view, text);
          });
          return {
            destroy() {
              stop();
              current = null;
            },
          };
        },
        filterTransaction(tr) {
          if (!tr.docChanged || tr.getMeta(ySyncPluginKey) !== undefined || !holding()) return true;
          const view = current;
          // Tiptap skips `updateState` for a refused transaction (raw-join-guard.ts).
          if (view) queueMicrotask(() => redraw(view));
          return false;
        },
        props: {
          // The content arrives around a caret that is on screen, and y-tiptap follows
          // the caret. The document opens at its top, not where its first text is.
          handleScrollToSelection: () => awaitsFirstSync(ydoc),
          handleTextInput(view, _from, _to, text) {
            if (!holding()) return false;
            // An input method reports the whole word again at each stage of it.
            if (!view.composing) typed += text;
            return true;
          },
          handleKeyDown(view, event) {
            if (view.composing || event.ctrlKey || event.metaKey || event.altKey) return false;
            if (!holding()) return false;
            if (event.key === "Enter") typed += "\n";
            else if (event.key === "Backspace") typed = [...typed].slice(0, -1).join("");
            else return false;
            return true;
          },
        },
      }),
    ];
  },
});

function replay(view: EditorView, text: string): void {
  view.dispatch(view.state.tr.setSelection(Selection.atEnd(view.state.doc))); // selection-ok: collapsed caret
  text.split("\n").forEach((line, i) => {
    if (i > 0) splitBlock(view.state, view.dispatch);
    if (line !== "") view.dispatch(view.state.tr.insertText(line));
  });
}
