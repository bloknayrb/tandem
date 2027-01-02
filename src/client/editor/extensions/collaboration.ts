import Collaboration from "@tiptap/extension-collaboration";
import type { Plugin } from "@tiptap/pm/state";
import { ySyncPluginKey, yUndoPluginKey } from "@tiptap/y-tiptap";
import type * as Y from "yjs";
import { type TextUndoManager, undoHistoryOf } from "../text-undo-manager";

/**
 * The editor's binding to its Y.Doc. The one place `Collaboration` is set up,
 * so no editor runs on Yjs's own undo manager, which can scramble text (see
 * `text-undo-manager.ts`). Make a new one per editor; the undo history is the
 * document's.
 */
export function editorCollaboration(ydoc: Y.Doc) {
  const fragment = ydoc.getXmlFragment("default");
  const undoManager = undoHistoryOf(ydoc);
  return Collaboration.extend({
    addProseMirrorPlugins() {
      const plugins: Plugin[] = this.parent?.() ?? [];
      for (const plugin of plugins) {
        if (plugin.spec.key === ySyncPluginKey) keepEmptyDocumentEmpty(plugin, fragment);
        if (plugin.spec.key === yUndoPluginKey) onlyAttach(plugin, undoManager);
      }
      return plugins;
    },
  }).configure({
    document: ydoc,
    fragment,
    yUndoOptions: { undoManager },
  });
}

/**
 * Replaces the undo plugin's view, which would destroy the history with the
 * editor. Tiptap wraps it so that the next editor can revive the manager, but
 * with the listeners of every editor before, which keeps those in memory.
 */
function onlyAttach({ spec }: Plugin, undoManager: TextUndoManager) {
  spec.view = (view) => ({
    destroy: undoManager.attach({
      binding: ySyncPluginKey.getState(view.state).binding,
      lastSelection: () => yUndoPluginKey.getState(view.state)?.prevSel ?? null,
    }),
  });
}

/**
 * Stops y-tiptap from writing the paragraph that only the editor needs.
 *
 * ProseMirror cannot show a document with no block, so it shows an empty
 * paragraph for one. y-tiptap leaves that out of Yjs in a new document, but
 * after the first edit it writes it with any editor change, a click included,
 * and outside the undo history. So undo everything in a new document, click, and
 * redo: the text came back beside that paragraph, below an empty line.
 *
 * Nothing is lost by waiting: the first edit that makes the document differ from
 * an empty one writes the paragraph too, as one undo step, as in a new document.
 */
function keepEmptyDocumentEmpty({ spec }: Plugin, fragment: Y.XmlFragment) {
  const syncView = spec.view;
  spec.view = (view) => {
    const sync = syncView?.(view) ?? {};
    return {
      ...sync,
      update: (current, previous) => {
        const { doc } = current.state;
        if (fragment.length === 0 && doc.type.createAndFill()?.eq(doc)) return;
        sync.update?.(current, previous);
      },
    };
  };
}
