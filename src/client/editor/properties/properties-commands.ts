import type { Editor } from "@tiptap/core";
import { yUndoPluginKey } from "@tiptap/y-tiptap";
import { FRONTMATTER_ATTRS, frontmatterBlock, setSource } from "../extensions/frontmatter-guard";
import { type FrontmatterViewMeta, frontmatterViewKey } from "../extensions/frontmatter-view";

/** What a note with no front matter starts from when a property is added. */
export const EMPTY_FRONTMATTER = "---\n---";

/** The note's front matter source, or null when it has none. */
export function readFrontmatter(editor: Editor): string | null {
  return frontmatterBlock(editor.state.doc)?.text ?? null;
}

/**
 * Writes `source` over the front matter, changing only the characters that differ
 * so that comments and authorship on the rest stay put; puts it on top of a note
 * that has none; removes the block when it holds nothing.
 */
export function writeFrontmatter(editor: Editor, source: string): void {
  const { state, view } = editor;
  const front = frontmatterBlock(state.doc)?.node;
  const { tr } = state;
  if (source === EMPTY_FRONTMATTER) {
    if (front) view.dispatch(tr.delete(0, front.nodeSize));
    return;
  }
  if (front) setSource(tr, 0, source);
  else {
    tr.insert(0, state.schema.nodes.paragraph.create(FRONTMATTER_ATTRS, state.schema.text(source)));
  }
  view.dispatch(tr);
}

/** A key that is the input method's own, such as the Enter that accepts a word (WebKit says 229). */
export const isComposing = (e: KeyboardEvent): boolean => e.isComposing || e.keyCode === 229;

/** Makes what comes next an undo step of its own. */
export function startUndoStep(editor: Editor): void {
  yUndoPluginKey.getState(editor.state)?.undoManager?.stopCapturing();
}

function sendToView(editor: Editor, meta: FrontmatterViewMeta): void {
  editor.view.dispatch(editor.state.tr.setMeta(frontmatterViewKey, meta));
}

export const showFrontmatterAsText = (editor: Editor, asText: boolean) =>
  sendToView(editor, { asText });

/** Opens the panel on a new property, in a note with or without front matter. */
export const requestNewProperty = (editor: Editor) => sendToView(editor, { add: true });
