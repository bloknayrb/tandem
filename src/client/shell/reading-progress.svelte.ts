import type { Editor } from "@tiptap/core";

/** Pixels left to scroll before the end of `last` is in view, from the top. */
function textRange(viewport: HTMLElement, content: HTMLElement): number {
  // The editor reserves trailing scroll space for outline jumps, so the end is
  // the last block's. A folded section's blocks have no box: pass over them.
  let last = content.lastElementChild;
  while (last?.previousElementSibling && last.getClientRects().length === 0) {
    last = last.previousElementSibling;
  }
  return (
    viewport.scrollTop +
    (last ?? content).getBoundingClientRect().bottom -
    viewport.getBoundingClientRect().top -
    viewport.clientHeight
  );
}

/**
 * How far down the document the view is, 0 to 1, or null with no editor.
 * `getPages` is the scroller of a `.pmd`'s pages while they lie over the text.
 */
export function createReadingProgress(
  getEditor: () => Editor | null,
  getPages: () => HTMLElement | null,
) {
  let progress = $state<number | null>(null);

  $effect(() => {
    const editor = getEditor();
    const pages = getPages();
    progress = null;
    if (!editor || editor.isDestroyed) return;
    const content = editor.view.dom;
    const viewport = pages ?? content.closest<HTMLElement>(".editor-scroll");
    if (!viewport) return;
    const update = () => {
      const range = pages ? pages.scrollHeight - pages.clientHeight : textRange(viewport, content);
      progress = range > 0 ? Math.max(0, Math.min(1, viewport.scrollTop / range)) : 1;
    };
    const observer = new ResizeObserver(update);
    observer.observe(viewport);
    for (const el of pages ? pages.children : [content]) observer.observe(el);
    viewport.addEventListener("scroll", update, { passive: true });
    update();
    return () => {
      observer.disconnect();
      viewport.removeEventListener("scroll", update);
    };
  });

  return {
    get value(): number | null {
      return progress;
    },
  };
}
