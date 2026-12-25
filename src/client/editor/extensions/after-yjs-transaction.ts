import type * as Y from "yjs";

/**
 * Run `redraw` once the Yjs transaction that called for it is over.
 *
 * A Y.Map observer must not dispatch to ProseMirror itself. When one Yjs
 * transaction changes a map and the text, the map's observer runs before
 * y-prosemirror has put the new text in the editor. A dispatch at that moment
 * makes y-prosemirror write the editor's OLD text over the new one, for
 * everyone: a reload from disk was undone that way, because it carries the
 * colours over in the same transaction.
 *
 * It still runs synchronously, right after every observer, and once however
 * often it was asked for.
 */
export function afterYjsTransaction(ydoc: Y.Doc, redraw: () => void) {
  let waiting = false;
  const cancel = () => {
    waiting = false;
    ydoc.off("afterAllTransactions", run);
  };
  const run = () => {
    cancel();
    redraw();
  };
  const request = () => {
    if (waiting) return;
    waiting = true;
    ydoc.on("afterAllTransactions", run);
  };
  return { request, cancel };
}
