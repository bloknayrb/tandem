import { TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { PE_BREAK, PE_MARK } from "./decoration-specs.js";
import { leafElementAt, nextLeafElement } from "./leaves.js";
import { pmdPageEditKey } from "./state.js";
import { foreign } from "./work.js";

/**
 * Where a click near a paired block's line goes (PR 4.5). A paired block's
 * line-height is below its face's, so each line's glyphs reach up over the
 * spacer before it, and WebKit sends a click there (the line's upper half) to
 * the end of the line or block before. The click is aimed again, just above
 * the line's baseline, where every engine puts it on that line.
 */

/**
 * The y to aim a click at `y` instead, given the block's line baselines in
 * order (CSS px, the same space as `y`); null when the click is already on a
 * line's box or below the block's last baseline. A click goes to the line
 * whose baseline is the first at or below it, unless it lies in the upper
 * half of the gap from the line before (that line's descent is its own).
 */
export function clickLine(y: number, baselines: readonly number[]): number | null {
  const k = baselines.findIndex((b) => b >= y);
  if (k < 0) return null;
  const aim = baselines[k] - 1;
  const lower = k === 0 ? -Infinity : (baselines[k - 1] + baselines[k]) / 2;
  return y > lower && y < aim ? aim : null;
}

/**
 * A plain click in the upper part of a paired block's line, over the spacer
 * its glyphs overlap: aimed again at the line (`clickLine`), since WebKit
 * puts it at the end of the block or line before.
 */
export function clickOnLine(view: EditorView, event: MouseEvent): boolean {
  if (!pmdPageEditKey.getState(view.state)?.layout) return false;
  if (event.button !== 0 || event.detail !== 1 || event.shiftKey || event.metaKey) return false;
  const block = clickedBlock(view, event);
  if (!block) return false;
  // A mark is a zero-height inline-block, so its top is its line's baseline.
  const baselines = [...block.querySelectorAll(`.${PE_MARK}`)].map(
    (m) => m.getBoundingClientRect().top,
  );
  const aim = clickLine(event.clientY, baselines);
  const at = aim === null ? null : view.posAtCoords({ left: event.clientX, top: aim });
  if (!at) return false;
  event.preventDefault();
  view.focus();
  foreign(
    () =>
      view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(at.pos)))), // selection-ok: a click aimed at its line
  );
  return true;
}

/**
 * The paired block a click lands in: the leaf holding its target (`leafElement`),
 * or the leaf after it (`nextLeafElement`) when the click is inside that one's box (WebKit can
 * target the block above when a line's glyphs reach over its spacer).
 */
function clickedBlock(view: EditorView, event: MouseEvent): Element | null {
  const target = event.target instanceof Element ? event.target : null;
  const block = leafElementAt(target, view.dom, event.clientY);
  for (const el of [block, block && nextLeafElement(block, view.dom)]) {
    if (!el?.querySelector(`:scope > .${PE_BREAK}`)) continue;
    const r = el.getBoundingClientRect();
    if (event.clientY >= r.top && event.clientY < r.bottom) return el;
  }
  return null;
}
