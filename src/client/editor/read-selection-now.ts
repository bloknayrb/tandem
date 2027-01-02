import type { PluginKey } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";

/**
 * Has ProseMirror read the browser's selection now, instead of when the browser
 * says that it changed. That can be a frame after a quick click's own events, and
 * a transaction sent in between draws the old selection back, so the click never
 * moves the caret. Call it before anything a click handler does to the editor.
 *
 * `domObserver` is ProseMirror's own and not in its types. Tiptap's Android plugin
 * calls the same two methods; the first runs a read that was already waiting. If an
 * upgrade renames them, only this is lost, not the rest of the click
 * (`margin-view.spec.ts` then fails).
 */
export function readSelectionNow(view: EditorView): void {
  const { domObserver } = view as unknown as {
    domObserver?: { forceFlush?(): void; flush?(): void };
  };
  domObserver?.forceFlush?.();
  domObserver?.flush?.();
}

/**
 * The same, before something that comes on its own time: an answer from the server, a
 * timer, a change in the shared document. The user may have moved the caret just before,
 * and drawing would put it back. It can bring in text typed a moment ago too, so work out
 * positions after it. A composition is left alone: ProseMirror keeps its caret, and
 * reading it early can cut it short.
 */
export function catchUp(view: EditorView): void {
  if (!view.isDestroyed && !view.composing) readSelectionNow(view);
}

/** Has the plugin under `key` draw again, for a reason that comes on its own time. */
export function redrawPlugin(view: EditorView, key: PluginKey, meta: unknown): void {
  catchUp(view);
  // What was brought in can close the editor.
  if (!view.isDestroyed) view.dispatch(view.state.tr.setMeta(key, meta));
}
