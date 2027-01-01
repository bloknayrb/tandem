import type { EditorView } from "@tiptap/pm/view";
import { pathKey } from "../../../shared/pmd/leaf-walk.js";
import { PX_PER_PT } from "../../../shared/pmd/page-model.js";
import { blockAt, PAST_LAST_WORD, type PmdPageHits } from "../../utils/pmd-pages.js";
import { PE_BREAK, PE_FLOW, PE_FREE } from "./decoration-specs.js";
import { leafElement } from "./leaves.js";
import { probeScale } from "./probes.js";
import { type PageEditState, pmdPageEditKey } from "./state.js";
import type { Underlay } from "./underlay.js";

/**
 * A click on a block the mode left to the page's drawing (fault 3 of the
 * 01-01 findings). A collapsed block is 0 high in the editor, so the space
 * where it is drawn belongs to the spacer of the block after it, and a click
 * there put the caret, and the typing, in that block. The page's click map
 * (the Pages view's hits) says which block is drawn under the pointer; when it
 * is a collapsed one, the mode opens the Text view with the caret at that
 * block's start instead.
 */

/** CSS px to the hits' 1/1000 pt. */
const MILLI_PER_PX = 1000 / PX_PER_PT;
/** Farther than this from every row's middle, a click is on no block: about a line of 12 pt text. */
const NEAR_ROW = 18_000;
/** How far beside a row's words (milli-points, a half inch) a click still counts as near it. */
const NEAR_SIDE = 36_000;
/** A row's middle above its baseline, as `blockAt` reckons it. */
const ROW_MIDDLE = 4_500;

/**
 * Whether a plain click went to a collapsed block: its start is given to
 * `onCollapsed` (just inside it), and the click is taken. A click on a block's own lines (a
 * free or flowing block's text), in a gap between pages, on a page whose
 * click map has not come, or far from every line, goes on as before.
 */
export function clickOnCollapsed(
  view: EditorView,
  event: MouseEvent,
  onCollapsed: ((pos: number) => void) | undefined,
): boolean {
  const st = pmdPageEditKey.getState(view.state);
  const u = st?.layout?.underlay;
  if (!st || !u || !onCollapsed || !plainClick(event)) return false;
  // Nothing collapsed that the click map names: no DOM read at all.
  if (!st.collapsedIds.some((id) => id !== null)) return false;
  if (onOwnLines(view, event)) return false;
  const spot = pageSpot(view, event, u);
  const hits = spot && u.images.hits(spot.n);
  const path = hits ? nearBlock(hits, spot.x, spot.y) : null;
  if (!path) return false;
  const k = collapsedIndex(st, path);
  // A collapsed block whose start was deleted: the click goes on, as if no block were named.
  const pos = k < 0 ? null : st.collapsed[k];
  if (pos === null) return false;
  event.preventDefault();
  // In a microtask: ending the mode unregisters the plugin, never inside its own handler.
  queueMicrotask(() => onCollapsed(pos + 1));
  return true;
}

/**
 * The collapsed leaf a click map's path names, by index, or -1. The whole
 * path: a code block in one item must not claim a click on another. Else the
 * top-level block's, the key of a leaf whose inner path is unknown
 * (`leafLayoutKeys`; PR 3027 review 8, finding 1), but only for a path no
 * leaf is known by: a click on an item the layout names is that item's
 * (PR 3027 review 9, finding 1). Several leaves can share that key; the
 * first is taken, the block's start, as every click was before inner paths:
 * the layout names no finer place to open at (review 10, finding 1).
 */
function collapsedIndex(st: PageEditState, path: readonly number[]): number {
  const key = pathKey(path);
  const exact = st.collapsedIds.indexOf(key);
  if (exact >= 0 || st.layout?.leafPaths?.includes(key)) return exact;
  return st.collapsedIds.indexOf(pathKey(path.slice(0, 1)));
}

/** Where on which page the click fell, in the hits' 1/1000 pt; null off every page. */
function pageSpot(
  view: EditorView,
  event: MouseEvent,
  u: Underlay,
): { n: number; x: number; y: number } | null {
  const content = view.dom.getBoundingClientRect();
  const scale = probeScale();
  const x = (event.clientX - content.left) / scale;
  const y = (event.clientY - content.top) / scale;
  const pitch = u.height + u.gap;
  const n = Math.floor(y / pitch);
  const inPage = y - n * pitch;
  if (n < 0 || n >= u.images.count || inPage > u.height || x < 0 || x > u.width) return null;
  return { n, x: x * MILLI_PER_PX, y: inPage * MILLI_PER_PX };
}

function plainClick(event: MouseEvent): boolean {
  return (
    event.button === 0 &&
    event.detail === 1 &&
    !event.shiftKey &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.altKey
  );
}

/**
 * `blockAt`, but only for a click within about a line of some row, above or
 * below it and beside it: a click level with a line but far out in the margin,
 * or in another column's gutter, finds nothing (PR 3009 review 4).
 */
export function nearBlock(hits: PmdPageHits, x: number, y: number): number[] | null {
  const byPath = new Map<number, PmdPageHits["rows"]>();
  for (const row of hits.rows) {
    const list = byPath.get(row[3]);
    if (list) list.push(row);
    else byPath.set(row[3], [row]);
  }
  const near = hits.rows.some((row) => {
    const [baseline, , , path] = row;
    if (path < 0 || Math.abs(y - (baseline - ROW_MIDDLE)) > NEAR_ROW) return false;
    const [left, right] = columnReach(hits.rows, rowExtent(row, byPath.get(path) ?? []));
    // `lastX` is a last word's start: on the right, as far as `blockAt`
    // reaches past it (PR 3027 review 4, finding 2).
    return x >= left - NEAR_SIDE && x <= right + Math.max(NEAR_SIDE, PAST_LAST_WORD);
  });
  return near ? blockAt(hits, x, y) : null;
}

/**
 * A block's reach widened on the right to its column's: as far as any row
 * level with its span reaches, so a click in a code block's or table's box
 * right of its short lines is still on it (PR 3027 review 15, finding 1). A
 * row in another column does not overlap the span, so the gutter stays out.
 */
function columnReach(rows: PmdPageHits["rows"], [left, right]: [number, number]): [number, number] {
  let reach = right;
  for (const [, f, l, path] of rows)
    if (path >= 0 && f <= right && l >= left) reach = Math.max(reach, l);
  return [left, reach];
}

/**
 * A row's reach beside it: its block's width in its own column, the block's
 * rows that overlap it or share its line. A table's empty cell is level with
 * its rows and inside that width (PR 3027 review 5, finding 3); a block
 * running on into the next column does not span the gutter between them
 * (PR 3027 review 7, finding 3).
 */
function rowExtent(row: PmdPageHits["rows"][number], rows: PmdPageHits["rows"]): [number, number] {
  const [baseline, firstX, lastX] = row;
  let left = firstX;
  let right = lastX;
  for (const [b, f, l] of rows)
    if (b === baseline || (f <= lastX && l >= firstX)) {
      left = Math.min(left, f);
      right = Math.max(right, l);
    }
  return [left, right];
}

/**
 * Whether the click is on a free or flowing block's own lines: its box, less
 * the spacer above its first line, where a collapsed block before it is
 * drawn. A paired block is never judged by its box (its lines run the page's
 * width, beside other columns' blocks): the click map decides for it.
 */
function onOwnLines(view: EditorView, event: MouseEvent): boolean {
  const el = leafElement(event.target instanceof Element ? event.target : null, view.dom);
  if (!el || !(el.classList.contains(PE_FREE) || el.classList.contains(PE_FLOW))) return false;
  const r = el.getBoundingClientRect();
  const spacer = el.querySelector(`:scope > .${PE_BREAK}`);
  const top = spacer ? spacer.getBoundingClientRect().bottom : r.top;
  return event.clientY >= top && event.clientY < r.bottom;
}
