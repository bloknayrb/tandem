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
