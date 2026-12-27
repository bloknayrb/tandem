/**
 * The page drawings under the editable text (plan step 4 §1, §4): each page
 * as the server draws it without the words of the blocks the window draws
 * itself, placed at its absolute y, n·(H+G), behind the editor.
 *
 * A page is always asked with every block paired on it at apply time, so a
 * block that later stops pairing (an edit) flows visibly in the browser and
 * never brings its old glyphs back. A page the server will not strip for
 * exactly that list refuses the whole layout: a word drawn by both would
 * show twice, and one drawn by neither would vanish.
 *
 * Every image is `decode()`d before the layout is dispatched, so the
 * decorations and the drawing change in the same task (plan item 2).
 */
import type { EditorView } from "@tiptap/pm/view";
import { fetchPmdPage, type PmdPages } from "../../utils/pmd-pages.js";
import { loadStrippedPage } from "../../utils/pmd-runs.js";

const PX = 96 / 72;
/** The gap between pages, in CSS px; the pass places page n at n·(H+G). */
export const PAGE_GAP_PX = 24;
/**
 * The most pages fetched at apply time. Above it the layout is refused for
 * now: reading pages as they come into view (plan §4, "unread pages") is
 * owed before this lifts.
 */
export const MAX_UNDERLAY_PAGES = 60;
const CONCURRENCY = 4;

export interface Underlay {
  /** Page width and height, and the gap between pages, in CSS px. */
  width: number;
  height: number;
  gap: number;
  /** One decoded image per page, in page order, and the URL it holds. */
  pages: { img: HTMLImageElement; url: string }[];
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

/** Whether the server removed exactly the blocks asked for, no more and no fewer. */
export function removedExactly(
  removed: readonly number[] | null,
  asked: readonly number[],
): boolean {
  return (
    removed !== null && removed.length === asked.length && removed.every((o, i) => o === asked[i])
  );
}

export interface UnderlayDeps {
  stripped: typeof loadStrippedPage;
  whole: typeof fetchPmdPage;
  decode: (url: string) => Promise<HTMLImageElement>;
  makeUrl: (svg: string) => string;
  revoke: (url: string) => void;
}

const DEFAULT_DEPS: UnderlayDeps = {
  stripped: loadStrippedPage,
  whole: fetchPmdPage,
  decode: async (url) => {
    const img = new Image();
    img.decoding = "sync";
    img.alt = "";
    img.src = url;
    await img.decode();
    return img;
  },
  makeUrl: (svg) => URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" })),
  revoke: (url) => URL.revokeObjectURL(url),
};

/**
 * Every page's drawing, decoded, or null when any page cannot be had exactly
 * (the caller refuses the layout). The caller releases the result.
 */
export async function loadUnderlay(
  documentId: string,
  pages: PmdPages,
  lists: readonly (readonly number[])[],
  alive: () => boolean,
  deps: UnderlayDeps = DEFAULT_DEPS,
): Promise<Underlay | null> {
  if (pages.pages > MAX_UNDERLAY_PAGES || lists.length !== pages.pages) return null;
  const out: ({ img: HTMLImageElement; url: string } | null)[] = new Array(pages.pages).fill(null);
  let failed = false;
  const one = async (n: number): Promise<void> => {
    const asked = lists[n];
    let url: string | null = null;
    if (asked.length === 0) {
      const page = await deps.whole(documentId, pages.key, n);
      if (page && page !== "stale") url = page.url;
    } else {
      const page = await deps.stripped(documentId, pages.key, n, asked, fetch, true);
      if (page && removedExactly(page.removed, asked)) url = deps.makeUrl(page.svg);
    }
    if (url === null || failed || !alive()) {
      failed = true;
      if (url !== null) deps.revoke(url);
      return;
    }
    try {
      out[n] = { img: await deps.decode(url), url };
    } catch {
      failed = true;
      deps.revoke(url);
    }
  };
  let next = 0;
  const worker = async () => {
    while (!failed && next < pages.pages) await one(next++);
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  const done = out.every((p) => p !== null);
  if (failed || !done || !alive()) {
    for (const p of out) if (p) deps.revoke(p.url);
    return null;
  }
  return {
    width: pages.width * PX,
    height: pages.height * PX,
    gap: PAGE_GAP_PX,
    pages: out as { img: HTMLImageElement; url: string }[],
  };
}

export function releaseUnderlay(u: Underlay, revoke: (url: string) => void = DEFAULT_DEPS.revoke) {
  for (const p of u.pages) revoke(p.url);
}

/** The layer element: a sibling before the editor, never inside it (ProseMirror owns that). */
export class UnderlayLayer {
  private el: HTMLDivElement | null = null;
  private shown: Underlay | null = null;
  private watch: ResizeObserver | null = null;

  show(view: EditorView, u: Underlay): void {
    const parent = view.dom.parentElement;
    if (!parent) throw new Error("editor not mounted");
    if (this.shown !== u) {
      this.remove();
      const el = document.createElement("div");
      el.className = "pmd-pe-under";
      el.setAttribute("aria-hidden", "true");
      el.style.cssText = `position:absolute;pointer-events:none;z-index:0;width:${u.width}px`;
      u.pages.forEach((p, n) => {
        p.img.style.cssText =
          `position:absolute;left:0;top:${n * (u.height + u.gap)}px;` +
          `width:${u.width}px;height:${u.height}px;user-select:none`;
        el.append(p.img);
      });
      parent.insertBefore(el, view.dom);
      this.el = el;
      this.shown = u;
      if (typeof ResizeObserver !== "undefined") {
        this.watch = new ResizeObserver(() => this.place(view));
        this.watch.observe(view.dom);
        // The editor is centred in its column: a column that narrows or
        // widens (a panel opening, a page zoom that narrows the viewport)
        // moves it without resizing it, so every box around it is watched.
        for (let up: Element | null = parent; up; up = up.parentElement) this.watch.observe(up);
      }
    }
    this.place(view);
  }

  /** Puts the layer where the editor's box is (same containing block: they are siblings). */
  private place(view: EditorView): void {
    if (!this.el) return;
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
  }

  remove(): void {
    this.watch?.disconnect();
    this.watch = null;
    this.el?.remove();
    this.el = null;
    this.shown = null;
  }
}
