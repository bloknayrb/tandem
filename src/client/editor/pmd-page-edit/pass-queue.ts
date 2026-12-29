/**
 * The page pass, run once per task after the task's last DOM write (PR 4.6).
 *
 * A keystroke is more than one transaction: the typed one, and one the
 * authorship plugin dispatches from inside it once y-sync has written the key
 * to Yjs, after which ProseMirror draws the typed character again. A pass run
 * in the first update would lay the document out, and that later write would
 * make the browser lay it out a second time (the outline's scroll spy forces
 * it). Queued in a microtask, the pass runs after all of them and its layout is
 * the only one. Nothing paints before a microtask, so stale spacer heights are
 * never seen.
 *
 * ProseMirror scrolls to the selection after plugin views update, which would
 * now be before the pass: while a pass is queued that scroll is held
 * (`holdScroll`, from the plugin's `handleScrollToSelection`) and done after
 * it. An engine without `overflow-anchor` (WebKit) has ProseMirror put the
 * scroll position back itself, also before the pass; for a task that does not
 * scroll to the selection the queue keeps the first visible block in place
 * across the pass instead.
 */
import type { EditorView } from "@tiptap/pm/view";
import { currentSerial, foreign, ours } from "./work.js";

/** Meta of the transaction dispatched after a queued pass that moved text. */
export const PASS_MOVED = "pmdPagePassMoved";

/** Whether the engine keeps the scroll position across a change above it by itself. */
const ANCHORS =
  typeof CSS !== "undefined" && typeof CSS.supports === "function"
    ? CSS.supports("overflow-anchor", "auto")
    : true;

export class PassQueue {
  private queued = false;
  private dead = false;
  private scrollOwed = false;

  /** `run` passes if the plugin's state still asks for one; it handles its own failure. */
  constructor(
    private readonly view: EditorView,
    private readonly run: () => boolean,
    private readonly anchors = ANCHORS,
  ) {}

  /** A pass wanted: one is queued for the end of this task, if none is. */
  ask(): void {
    if (this.queued || this.dead) return;
    this.queued = true;
    const at = currentSerial();
    queueMicrotask(() => {
      this.queued = false;
      if (this.dead || this.view.isDestroyed) return;
      ours("view", () => this.flush(), at);
    });
  }

  /** True (ProseMirror's own scroll skipped) while a pass is queued; the scroll follows it. */
  holdScroll(): boolean {
    if (!this.queued) return false;
    this.scrollOwed = true;
    return true;
  }

  /**
   * No pass from this queue again (its view is destroyed or made again). A
   * scroll it held is still owed to the view: ProseMirror skipped its own.
   */
  cancel(): void {
    this.dead = true;
    if (!this.scrollOwed) return;
    this.scrollOwed = false;
    queueMicrotask(() => {
      if (!this.view.isDestroyed) foreign(() => scrollToSelection(this.view));
    });
  }

  private flush(): void {
    const scroll = this.scrollOwed;
    this.scrollOwed = false;
    const keep = scroll || this.anchors ? null : anchorOf(this.view, this.scroller());
    let moved = false;
    try {
      moved = this.run();
    } finally {
      if (keep) restore(keep);
      if (scroll && !this.view.isDestroyed) foreign(() => scrollToSelection(this.view));
    }
    // Plugin views updated before the pass read the old geometry (the slash
    // menu places itself by coordsAtPos): a transaction with no change has
    // them update again. Only when the pass moved text, so steady typing
    // dispatches nothing. `addToHistory: false` keeps it out of any history;
    // y-tiptap reads that meta only from a transaction that changes the
    // document (its undo group is never closed by this one).
    if (moved && !this.view.isDestroyed)
      foreign(() =>
        this.view.dispatch(
          this.view.state.tr.setMeta(PASS_MOVED, true).setMeta("addToHistory", false),
        ),
      );
  }

  private scrollEl: Element | null | undefined;
  /** The element that scrolls the editor, found once (each look walks computed styles). */
  private scroller(): Element | null {
    if (this.scrollEl === undefined || !this.scrollEl?.isConnected)
      this.scrollEl = scrollerOf(this.view.dom) ?? document.scrollingElement;
    return this.scrollEl;
  }
}

interface Anchor {
  scroller: Element;
  block: Element;
  top: number;
}

/**
 * The first top-level block whose box reaches below the scroller's top, and
 * where it is. The document's own scrolling element has its top at the
 * viewport's. Blocks stand in document order down the page, so a binary
 * search finds it in a few rects (one forced layout, then cached geometry).
 */
function anchorOf(view: EditorView, scroller: Element | null): Anchor | null {
  if (!scroller) return null;
  const edge = scroller === document.scrollingElement ? 0 : scroller.getBoundingClientRect().top;
  const blocks = view.dom.children;
  // A hidden block (a collapsed marker line) has an empty box: the next shown
  // one stands in for it, so the order holds.
  const shown = (i: number): { i: number; r: DOMRect } | null => {
    for (let j = i; j < blocks.length; j++) {
      const r = blocks[j].getBoundingClientRect();
      if (r.bottom !== r.top || r.right !== r.left) return { i: j, r };
    }
    return null;
  };
  let lo = 0;
  let hi = blocks.length;
  while (lo < hi) {
    const at = shown((lo + hi) >> 1);
    if (!at || at.i >= hi) hi = (lo + hi) >> 1;
    else if (at.r.bottom > edge) hi = at.i;
    else lo = at.i + 1;
  }
  const at = shown(lo);
  return at && at.r.bottom > edge ? { scroller, block: blocks[at.i], top: at.r.top } : null;
}

function restore(a: Anchor): void {
  if (!a.block.isConnected) return;
  const moved = a.block.getBoundingClientRect().top - a.top;
  if (moved) a.scroller.scrollTop += moved;
}

function scrollerOf(el: Element): Element | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const y = getComputedStyle(p).overflowY;
    if (y === "auto" || y === "scroll") return p;
  }
  return null;
}

/**
 * ProseMirror's own scroll to the selection, the one `updateState` runs and
 * `handleScrollToSelection` can skip. Marked internal in its types, so it is
 * reached by name; `pass-queue.test.ts` fails if it is gone.
 */
export function scrollToSelection(view: EditorView): void {
  (view as unknown as { scrollToSelection(): void }).scrollToSelection();
}
