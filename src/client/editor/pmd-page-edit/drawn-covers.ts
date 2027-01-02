/**
 * A block the mode shows only in the page's drawing (a note box, a struck
 * item: "collapsed") cannot move until the next layout, so text that an edit
 * moves down is drawn over it meanwhile. Until the next layout's drawings
 * arrive, each such drawing that the editor's text now overlaps is papered
 * over, in the colour of the ground it stands on (plan
 * pmd-render/drawn-covers, Rev 7). The moved text stays readable above the
 * paper; the drawing comes back with the next layout.
 *
 * Measured rather than reasoned from the edit: text moves down for more than
 * Enter (a paste, typing that wraps, Claude's edit), and the overlap is a
 * fact about the screen. At most one read pass per animation frame, and none
 * when no collapsed block with a box lies after the first change.
 */
import type { Transaction } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import type { DrawnBox } from "../../utils/pmd-runs.js";
import { syncStepMap } from "./block-remap.js";
import { COVER_PAD, firstChange, PX } from "./moved-markers.js";
import { pmdPageEditKey } from "./state.js";
import { layerOf, type PageCover, type UnderlayLayer } from "./underlay.js";

/** How far two boxes must overlap, in viewport px both ways, to count. */
const OVERLAP_PX = 1;
/** How deep a text rect must reach into a drawn box, as a share of its own height (`reaches`). */
const REACH_SHARE = 0.3;

interface OnScreen {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * The boxes that pass the client's own checks (plan Rev 5, item 4), by
 * laid-out path key; a key may come in several entries (one per span asked).
 */
export function checkedBoxes(drawn: unknown): Map<string, DrawnBox[]> {
  const out = new Map<string, DrawnBox[]>();
  if (!Array.isArray(drawn)) return out;
  for (const entry of drawn) {
    if (!Array.isArray(entry) || typeof entry[0] !== "string" || !Array.isArray(entry[1])) continue;
    const boxes = (entry[1] as unknown[]).filter(isBox);
    if (boxes.length > 0) out.set(entry[0], [...(out.get(entry[0]) ?? []), ...boxes]);
  }
  return out;
}

function isBox(b: unknown): b is DrawnBox {
  if (!Array.isArray(b) || b.length !== 10) return false;
  const [page, l, r, t, bottom, colour, gl, gr, gt, gb] = b as unknown[];
  const nums = [page, l, r, t, bottom, gl, gr, gt, gb];
  if (!nums.every((n) => typeof n === "number" && Number.isFinite(n))) return false;
  const [p, L, R, T, B, GL, GR, GT, GB] = nums as number[];
  if (!Number.isInteger(p) || p < 0 || R <= L || B <= T) return false;
  if (!(GL <= L && R <= GR && GT <= T && B <= GB)) return false;
  return colour === null || (typeof colour === "string" && /^[0-9a-f]{6}$/.test(colour));
}

/** The cover for `box`: a pixel more on every side, but never past its ground. */
export function coverOf(box: DrawnBox): PageCover {
  const [page, l, r, t, b, colour, gl, gr, gt, gb] = box;
  const left = Math.max(l * PX - COVER_PAD, gl * PX);
  const top = Math.max(t * PX - COVER_PAD, gt * PX);
  const right = Math.min(r * PX + COVER_PAD, gr * PX);
  const bottom = Math.min(b * PX + COVER_PAD, gb * PX);
  return {
    page,
    left,
    top,
    width: right - left,
    height: bottom - top,
    ...(colour === null ? {} : { colour }),
  };
}

/** Whether two viewport boxes share more than `OVERLAP_PX` each way. */
export function overlapping(a: OnScreen, b: OnScreen): boolean {
  const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  return w > OVERLAP_PX && h > OVERLAP_PX;
}

/**
 * A text rect reaching into a drawn box by more than the overhang of a line's
 * content area past its glyphs: over `OVERLAP_PX` wide, and over
 * `REACH_SHARE` of the rect's own height deep. A line that did not move can
 * brush the box below by a pixel or two; a moved line reaches far into it
 * (PR 3053 review, finding 4).
 */
export function reaches(text: OnScreen, box: OnScreen): boolean {
  const h = Math.min(text.bottom, box.bottom) - Math.max(text.top, box.top);
  return overlapping(text, box) && h > REACH_SHARE * (text.bottom - text.top);
}

/** What one layout's collapsed blocks are drawn as, and the edits since. */
export class DrawnCovers {
  private boxes = new Map<string, DrawnBox[]>();
  /** The first change since the layout, in the current document; null: none. */
  private from: number | null = null;
  private frame = 0;

  constructor(private readonly view: EditorView) {}

  /** A layout was applied: its boxes, and nothing due. */
  laid(drawn: unknown): void {
    this.boxes = checkedBoxes(drawn);
    this.from = null;
    this.cancel();
  }

  /** The editor took these transactions: note where they first changed it, and look soon. */
  edited(all: readonly Transaction[]): void {
    if (this.boxes.size === 0) return;
    for (const tr of all) {
      if (!tr.docChanged) continue;
      // A y-sync transaction replaces the whole document in one step, which
      // would map any place to 0: map by the leaves it left alike instead
      // (as-built review, finding 2).
      const map =
        tr.getMeta(ySyncPluginKey) !== undefined ? syncStepMap(tr.before, tr.doc) : tr.mapping;
      const mapped = this.from === null ? null : map.map(this.from, -1);
      const first = firstChange(tr)?.[1] ?? null;
      const at = [mapped, first].filter((x): x is number => x !== null);
      if (at.length > 0) this.from = Math.min(...at);
    }
    this.schedule();
  }

  /**
   * A collapsed leaf's boxes: its own key's, or, when its inner path was not
   * known and it carries its top-level block's key, the boxes inside that
   * block, but only when no shown leaf carries the same key: then every
   * leaf so keyed is collapsed, and no editable sibling's box can be taken
   * (PR 3053 reviews 2 and 4).
   */
  private boxesOf(
    id: string,
    ids: readonly (string | null)[],
    leafPaths: readonly (string | null)[] | null,
  ): readonly DrawnBox[] {
    const own = this.boxes.get(id);
    if (own || id.includes(".") || !leafPaths) return own ?? [];
    const keyed = leafPaths.filter((k) => k === id).length;
    if (keyed !== ids.filter((k) => k === id).length) return [];
    const inside: DrawnBox[] = [];
    for (const [k, b] of this.boxes) if (k.startsWith(`${id}.`)) for (const x of b) inside.push(x);
    return inside;
  }

  stop(): void {
    this.cancel();
    this.boxes.clear();
  }

  private cancel(): void {
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0;
  }

  private schedule(): void {
    if (this.frame || this.from === null || this.boxes.size === 0) return;
    const layer = layerOf(this.view);
    if (!layer) return;
    const generation = layer.generation;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      // New drawings came meanwhile and took any covers away: look again at
      // the next frame, against them (as-built review, finding 6).
      // The same layer still: a rebuilt plugin view has a layer of its own
      // (PR 3053 review 3, finding 3).
      if (layer.generation === generation && layerOf(this.view) === layer) this.look(layer);
      else this.schedule();
    });
  }

  /** Cover each collapsed block after the first change whose drawing shown text overlaps. */
  private look(layer: UnderlayLayer): void {
    const from = this.from;
    const st = pmdPageEditKey.getState(this.view.state);
    if (from === null || !st) return;
    const wanted: { box: DrawnBox; on: OnScreen; pos: number }[] = [];
    const reach = window.innerHeight;
    st.collapsed.forEach((pos, i) => {
      const id = st.collapsedIds[i];
      if (pos === null || pos < from || id === null) return;
      for (const box of this.boxesOf(id, st.collapsedIds, st.layout?.leafPaths ?? null)) {
        const on = onScreen(layer, box);
        // Near the view only: a layout comes long before the reader scrolls far.
        if (on && on.bottom > -reach && on.top < 2 * reach) wanted.push({ box, on, pos });
      }
    });
    if (wanted.length === 0) return;
    const hidden = new Set(st.collapsed.filter((p): p is number => p !== null));
    const highest = Math.min(...wanted.map((w) => w.on.top));
    const lowest = Math.max(...wanted.map((w) => w.on.bottom));
    const rects = shownRects(this.view, from, highest, lowest, hidden);
    const covers = wanted
      .filter((w) => rects.some((r) => r.top < w.on.bottom && reaches(r, w.on)))
      .map((w) => coverOf(w.box));
    // Tied to the drawings these boxes were sent with: measured after a layout
    // was applied but before its pass shows it, they wait for it (finding 2).
    if (covers.length > 0) layer.cover(covers, st.layout?.underlay ?? null);
  }
}

function onScreen(layer: UnderlayLayer, box: DrawnBox): OnScreen | null {
  const page = layer.pageOnScreen(box[0]);
  if (!page) return null;
  const k = PX * page.scale;
  return {
    left: page.left + box[1] * k,
    right: page.left + box[2] * k,
    top: page.top + box[3] * k,
    bottom: page.top + box[4] * k,
  };
}

/**
 * The text rects of the leaves from `from` on that the editor shows (not the
 * collapsed ones, not widgets), stopping at the first leaf below `lowest`:
 * the leaves after the last collapsed block too, which a deletion moves up
 * over it (as-built review, finding 5). A leaf wholly above `highest` is
 * passed without reading its text (finding 4).
 */
function shownRects(
  view: EditorView,
  from: number,
  highest: number,
  lowest: number,
  hidden: ReadonlySet<number>,
): OnScreen[] {
  const out: OnScreen[] = [];
  let done = false;
  const doc = view.state.doc;
  doc.nodesBetween(from, doc.content.size, (node, pos) => {
    if (done) return false;
    // A collapsed block of any kind (a table too) is passed whole: its cells'
    // text still lays out, unseen, over its own drawing (PR 3053 review, finding 1).
    if (hidden.has(pos)) return false;
    if (!node.isTextblock) return true;
    const el = view.nodeDOM(pos);
    if (!(el instanceof HTMLElement)) return false;
    const box = el.getBoundingClientRect();
    if (box.top > lowest) {
      done = true;
      return false;
    }
    if (box.bottom < highest) return false;
    for (const r of textRects(el)) out.push(r);
    return false;
  });
  return out;
}

function textRects(el: HTMLElement): OnScreen[] {
  const out: OnScreen[] = [];
  const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    if (n.parentElement?.closest(".ProseMirror-widget")) continue;
    range.selectNodeContents(n);
    for (const r of range.getClientRects()) out.push(r);
  }
  return out;
}
