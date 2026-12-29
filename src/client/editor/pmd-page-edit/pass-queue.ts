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
    private readonly run: () => void,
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

  cancel(): void {
    this.dead = true;
  }

  private flush(): void {
    const scroll = this.scrollOwed;
    this.scrollOwed = false;
    const keep = scroll || this.anchors ? null : anchorOf(this.view);
    try {
      this.run();
    } finally {
      if (keep) restore(keep);
      if (scroll && !this.view.isDestroyed) foreign(() => scrollToSelection(this.view));
    }
  }
}

interface Anchor {
  scroller: Element;
  block: Element;
  top: number;
}

/** The first top-level block whose box reaches below the scroller's top, and where it is. */
function anchorOf(view: EditorView): Anchor | null {
  const scroller = scrollerOf(view.dom);
  if (!scroller) return null;
  const edge = scroller.getBoundingClientRect().top;
  for (const block of view.dom.children) {
    const r = block.getBoundingClientRect();
    if (r.bottom > edge) return { scroller, block, top: r.top };
  }
  return null;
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
