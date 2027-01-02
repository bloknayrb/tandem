/**
 * The page drawings under the editable text (plan step 4 §1, §4; plan 4.4
 * §3): a white box per page at its absolute y, n·(H+G), behind the editor,
 * each holding its page's drawing once it has loaded. Loading or releasing a
 * drawing moves nothing: the boxes are sized from the pages answer.
 *
 * A page is always asked with every block paired on it at apply time, so a
 * block that later stops pairing (an edit) flows visibly in the browser and
 * never brings its old glyphs back. A page the server will not strip for
 * exactly that list ends editing on the page: a word drawn by both would
 * show twice, and one drawn by neither would vanish.
 *
 * Which drawings are loaded follows the view (`page-images.ts`): the layer
 * watches the scroll and tells its instance the pages near it.
 */

import type { EditorView } from "@tiptap/pm/view";
import { PMD_PAGE_PAPER } from "../../utils/colors.js";
import {
  joinWindows,
  type PageImages,
  type PageTrouble,
  type PageWindow,
  pageWindow,
} from "./page-images.js";

const PX = 96 / 72;

/** On the scroller while page drawings show: `editor.css` turns its overflow-anchor off. */
export const NO_ANCHOR = "data-pmd-no-anchor";

/** How many layers show in each scroller: the last to leave turns anchoring back on. */
const anchorHolds = new WeakMap<Element, number>();

export function holdAnchor(scroller: Element): void {
  anchorHolds.set(scroller, (anchorHolds.get(scroller) ?? 0) + 1);
  scroller.setAttribute(NO_ANCHOR, "");
}

export function releaseAnchor(scroller: Element): void {
  const left = (anchorHolds.get(scroller) ?? 1) - 1;
  if (left > 0) anchorHolds.set(scroller, left);
  else {
    anchorHolds.delete(scroller);
    scroller.removeAttribute(NO_ANCHOR);
  }
}
/** The gap between pages, in CSS px; the pass places page n at n·(H+G). */
export const PAGE_GAP_PX = 24;

export interface Underlay {
  /** Page width and height, and the gap between pages, in CSS px. */
  width: number;
  height: number;
  gap: number;
  /** This layout instance's drawings. */
  images: PageImages;
}

/** The underlay of one layout: its geometry from the pages answer (points), its drawings lazy. */
export function makeUnderlay(
  pages: { width: number; height: number },
  images: PageImages,
): Underlay {
  return { width: pages.width * PX, height: pages.height * PX, gap: PAGE_GAP_PX, images };
}

/**
 * For each page, the ascending answer ordinals of the paired blocks that have
 * a line on it. Pure: the tests hold it to the models' pages.
 */
export function strippedLists(
  paired: readonly { ordinal: number; model: { lines: readonly { page: number }[] } }[],
  count: number,
): number[][] {
  const lists: Set<number>[] = Array.from({ length: count }, () => new Set());
  for (const b of paired)
    for (const l of b.model.lines) {
      if (!Number.isInteger(l.page) || l.page < 0 || l.page >= count)
        throw new RangeError("line off the pages");
      lists[l.page].add(b.ordinal);
    }
  return lists.map((s) => [...s].sort((a, z) => a - z));
}

export function releaseUnderlay(u: Underlay): void {
  u.images.destroy();
}

/** The nearest scrolling ancestor of `el`, or null (the document scrolls). */
function scrollerOf(el: Element): HTMLElement | null {
  for (let up = el.parentElement; up; up = up.parentElement) {
    const y = getComputedStyle(up).overflowY;
    if (y === "auto" || y === "scroll") return up;
  }
  return null;
}

/** A box over a page's drawing, in CSS px from the page's corner. */
export interface PageCover {
  page: number;
  left: number;
  top: number;
  width: number;
  height: number;
  /** The ground it stands on, `rrggbb` (`drawn-covers.ts`); the page's paper when absent. */
  colour?: string;
}

/** A cover's background: its ground's colour, checked again here, or the page's paper. */
function ground(colour: string | undefined): string {
  return colour !== undefined && /^[0-9a-f]{6}$/.test(colour) ? `#${colour}` : PMD_PAGE_PAPER;
}

/** The layer showing under each editor, for what edits cover on its pages (`moved-markers.ts`). */
const layers = new WeakMap<EditorView, UnderlayLayer>();

/** The layer under `view`'s text, or null when none is shown. */
export function layerOf(view: EditorView): UnderlayLayer | null {
  return layers.get(view) ?? null;
}

/** How close, in viewport px, the layer's corner must be to the editor's to be left where it is. */
const PLACED_PX = 1 / 128;

/** The layer element: a sibling before the editor, never inside it (ProseMirror owns that). */
export class UnderlayLayer {
  private el: HTMLDivElement | null = null;
  private boxes: HTMLDivElement[] = [];
  private shown: Underlay | null = null;
  private watch: ResizeObserver | null = null;
  private scroller: HTMLElement | null = null;
  private lastTop = 0;
  private dir: -1 | 0 | 1 = 0;
  private asked = 0;
  /** The window set at dispatch (the caret's, joined with the view's): kept until the reader scrolls. */
  private dispatched: PageWindow | null = null;
  /** What `cover` put over the drawings, gone with them. */
  private covers: HTMLDivElement[] = [];
  /** The boxes covered, so a box covered again adds no second div. */
  private coverKeys = new Set<string>();
  /** Covers for drawings not shown yet (`cover`), put when they are. */
  private pending: { u: Underlay; boxes: readonly PageCover[] } | null = null;
  private view: EditorView | null = null;
  /** Counts the drawings shown: a cover measured against older ones is not put (`drawn-covers.ts`). */
  generation = 0;

  /**
   * `onChanged`: a drawing was shown or released (the colour sheet follows
   * it); `onTrouble`: a page's drawing cannot be had.
   */
  constructor(
    private readonly onChanged: (n: number) => void = () => {},
    private readonly onTrouble: (kind: PageTrouble, n: number) => void = () => {},
  ) {}

  show(view: EditorView, u: Underlay): void {
    const parent = view.dom.parentElement;
    if (!parent) throw new Error("editor not mounted");
    if (this.shown !== u) {
      this.remove();
      this.generation++;
      const el = document.createElement("div");
      el.className = "pmd-pe-under";
      el.setAttribute("aria-hidden", "true");
      const all = u.images.count * (u.height + u.gap);
      // forced-color-adjust: a forced palette must not turn the black ink
      // white over these white pages, nor hide the pages themselves.
      el.style.cssText =
        `position:absolute;pointer-events:none;z-index:0;width:${u.width}px;` +
        `height:${all}px;forced-color-adjust:none`;
      for (let n = 0; n < u.images.count; n++) {
        const box = document.createElement("div");
        box.dataset.pmdPage = String(n);
        box.style.cssText =
          `position:absolute;left:0;top:${n * (u.height + u.gap)}px;` +
          `width:${u.width}px;height:${u.height}px;background:${PMD_PAGE_PAPER};` +
          // The edge is the theme's chrome, not the file's ink: the page sits
          // straight on the editor's ground, which may be near white.
          "box-shadow:var(--tandem-page-shadow);forced-color-adjust:none;overflow:hidden";
        el.append(box);
        this.boxes.push(box);
      }
      parent.insertBefore(el, view.dom);
      this.el = el;
      this.shown = u;
      this.dispatched = u.images.window();
      for (let n = 0; n < u.images.count; n++) this.put(n);
      const pending = this.pending;
      this.pending = null;
      if (pending?.u === u) this.cover(pending.boxes);
      u.images.listen({
        changed: (n) => {
          this.put(n);
          this.onChanged(n);
        },
        trouble: (kind, n) => this.onTrouble(kind, n),
      });
      this.scroller = scrollerOf(el);
      if (this.scroller) {
        // Images arriving above the view must never scroll it. An attribute
        // and a stylesheet rule, not an inline style: the app rewrites the
        // scroller's whole inline style (a file dragged over it), which would
        // drop an inline overflow-anchor.
        holdAnchor(this.scroller);
        this.lastTop = this.scroller.scrollTop;
      }
      document.addEventListener("scroll", this.onScroll, { capture: true, passive: true });
      if (typeof ResizeObserver !== "undefined") {
        this.watch = new ResizeObserver(() => this.place(view));
        this.watch.observe(view.dom);
        // The editor is centred in its column: a column that narrows or
        // widens (a panel opening, a page zoom that narrows the viewport)
        // moves it without resizing it, so every box around it is watched.
        for (let up: Element | null = parent; up; up = up.parentElement) this.watch.observe(up);
      }
    }
    layers.set(view, this);
    this.view = view;
    this.place(view);
  }

  /**
   * Paper over parts of the drawings (a list item's marker that an edit moved
   * the item away from: plan L2b, option C), until the next layout's
   * drawings, which come in a new layer state (`show` of another underlay).
   */
  cover(boxes: readonly PageCover[], forUnderlay: Underlay | null = null): void {
    // Worked out for a layout whose drawings are not shown yet (its pass is
    // queued): kept for them, as `show` would take them off the old ones
    // (merge review of PR 3027).
    if (forUnderlay && forUnderlay !== this.shown) {
      const held = this.pending?.u === forUnderlay ? this.pending.boxes : [];
      this.pending = { u: forUnderlay, boxes: [...held, ...boxes] };
      return;
    }
    for (const b of boxes) {
      const box = this.boxes[b.page];
      const ok = [b.left, b.top, b.width, b.height].every(Number.isFinite);
      if (!box || !ok || !(b.width > 0) || !(b.height > 0)) continue;
      const key = `${b.page}:${b.left}:${b.top}:${b.width}:${b.height}:${b.colour ?? ""}`;
      if (this.coverKeys.has(key)) continue;
      this.coverKeys.add(key);
      const el = document.createElement("div");
      el.className = "pmd-pe-cover";
      el.style.cssText =
        `position:absolute;left:${b.left}px;top:${b.top}px;width:${b.width}px;` +
        `height:${b.height}px;background:${ground(b.colour)};z-index:1;forced-color-adjust:none`;
      this.covers.push(el);
      box.append(el);
    }
  }

  /**
   * Page `n`'s box in the viewport, and CSS px on screen per px of the page:
   * what a cover in page px is measured against the editor's text with.
   */
  pageOnScreen(n: number): { left: number; top: number; scale: number } | null {
    const box = this.boxes[n];
    const width = this.shown?.width ?? 0;
    if (!box || !(width > 0)) return null;
    const r = box.getBoundingClientRect();
    return { left: r.left, top: r.top, scale: r.width / width };
  }

  /** Page `n`'s box holds its drawing when it has one, and nothing else. */
  private put(n: number): void {
    const box = this.boxes[n];
    const img = this.shown?.images.image(n) ?? null;
    if (!box) return;
    // Its covers stay over whatever drawing it holds.
    const covers = this.covers.filter((c) => c.parentElement === box);
    if (img && img.parentElement !== box) {
      img.style.cssText = "display:block;width:100%;height:100%;user-select:none";
      box.replaceChildren(img, ...covers);
    } else if (!img && box.querySelector("img")) box.replaceChildren(...covers);
  }

  private readonly onScroll = (e: Event): void => {
    // Only the editor's own scroller (another panel scrolling is not reading).
    if (e.target !== (this.scroller ?? document)) return;
    this.dispatched = null;
    this.refresh();
  };

  /** Tells the instance the pages near the view, after a frame. */
  private refresh(): void {
    if (this.asked || !this.shown) return;
    this.asked = requestAnimationFrame(() => {
      this.asked = 0;
      const u = this.shown;
      if (!u) return;
      const top = this.scroller ? this.scroller.scrollTop : window.scrollY;
      if (top !== this.lastTop) this.dir = top > this.lastTop ? 1 : -1;
      this.lastTop = top;
      const w = this.scrollWindow();
      if (w) u.images.setWindow(this.dispatched ? joinWindows(this.dispatched, w) : w);
    });
  }

  /** The load window for the pages in view now, or null when the layer is not laid out. */
  scrollWindow(): PageWindow | null {
    const u = this.shown;
    const el = this.el;
    if (!u || !el || u.images.count === 0) return null;
    const rect = el.getBoundingClientRect();
    const all = u.images.count * (u.height + u.gap);
    if (!(rect.height > 0) || !(all > 0)) return null;
    const pitch = (rect.height / all) * (u.height + u.gap);
    const clip = this.scroller?.getBoundingClientRect();
    const viewTop = clip ? Math.max(clip.top, 0) : 0;
    const viewBottom = clip ? Math.min(clip.bottom, window.innerHeight) : window.innerHeight;
    const first = Math.floor((viewTop - rect.top) / pitch);
    const last = Math.floor((viewBottom - rect.top) / pitch);
    return pageWindow(first, last, u.images.count, this.dir);
  }

  /** Puts the layer where the editor's box is (same containing block: they are siblings). */
  private place(view: EditorView): void {
    if (!this.el) return;
    // Read before any write: where it already sits right (every keystroke
    // after the first), nothing is written, so no layout is forced twice.
    const at = view.dom.getBoundingClientRect();
    const now = this.el.getBoundingClientRect();
    if (Math.abs(at.left - now.left) < PLACED_PX && Math.abs(at.top - now.top) < PLACED_PX) {
      // A zoom or a resize changes which pages are in view.
      this.refresh();
      return;
    }
    this.el.style.left = `${view.dom.offsetLeft}px`;
    this.el.style.top = `${view.dom.offsetTop}px`;
    // offsetLeft/Top are whole pixels; a centred editor sits at a fraction.
    // Rects are in viewport pixels (a page zoom scales them), styles are not.
    const want = view.dom.getBoundingClientRect();
    const got = this.el.getBoundingClientRect();
    const scale = this.el.offsetWidth > 0 ? got.width / this.el.offsetWidth : 1;
    if (!(scale > 0)) return;
    this.el.style.left = `${view.dom.offsetLeft + (want.left - got.left) / scale}px`;
    this.el.style.top = `${view.dom.offsetTop + (want.top - got.top) / scale}px`;
    // A zoom or a resize changes which pages are in view.
    this.refresh();
  }

  remove(): void {
    this.watch?.disconnect();
    this.watch = null;
    document.removeEventListener("scroll", this.onScroll, { capture: true });
    if (this.asked) cancelAnimationFrame(this.asked);
    this.asked = 0;
    if (this.scroller) releaseAnchor(this.scroller);
    this.scroller = null;
    this.shown?.images.listen(null);
    this.el?.remove();
    this.el = null;
    this.boxes = [];
    this.covers = [];
    this.coverKeys = new Set();
    if (this.view && layers.get(this.view) === this) layers.delete(this.view);
    this.view = null;
    this.shown = null;
    this.dispatched = null;
    this.dir = 0;
  }
}
