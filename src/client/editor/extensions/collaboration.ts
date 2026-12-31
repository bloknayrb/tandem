import Collaboration from "@tiptap/extension-collaboration";
import type * as Y from "yjs";
import { TextUndoManager } from "../text-undo-manager";

/**
 * The editor's binding to its Y.Doc. The one place `Collaboration` is set up,
 * so no editor runs on Yjs's own undo manager, which can scramble text (see
 * `text-undo-manager.ts`). Make a new one per editor: it owns the undo history.
 */
export function editorCollaboration(ydoc: Y.Doc) {
  const fragment = ydoc.getXmlFragment("default");
  return Collaboration.configure({
    document: ydoc,
    fragment,
    yUndoOptions: { undoManager: new TextUndoManager(fragment) },
  });
}
