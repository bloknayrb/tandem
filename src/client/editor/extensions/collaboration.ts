import Collaboration from "@tiptap/extension-collaboration";
import type { Plugin } from "@tiptap/pm/state";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import type * as Y from "yjs";
import { TextUndoManager } from "../text-undo-manager";

/**
 * The editor's binding to its Y.Doc. The one place `Collaboration` is set up,
 * so no editor runs on Yjs's own undo manager, which can scramble text (see
 * `text-undo-manager.ts`). Make a new one per editor: it owns the undo history.
 */
export function editorCollaboration(ydoc: Y.Doc) {
  const fragment = ydoc.getXmlFragment("default");
  return Collaboration.extend({
    addProseMirrorPlugins() {
      const plugins: Plugin[] = this.parent?.() ?? [];
      for (const plugin of plugins) {
        if (plugin.spec.key === ySyncPluginKey) keepEmptyDocumentEmpty(plugin, fragment);
      }
      return plugins;
    },
  }).configure({
    document: ydoc,
    fragment,
    yUndoOptions: { undoManager: new TextUndoManager(fragment) },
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
