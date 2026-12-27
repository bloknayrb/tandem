/**
 * Which outline heading the reader is in: the last heading on screen at or
 * above a line near the top of the scroller.
 *
 * Pure, so the search can be tested without a layout engine. The component
 * supplies the two things only a live view knows: which headings are hidden by
 * a collapsed section, and how far down the screen a heading sits.
 *
 * It used to measure every heading on every scroll event (87% of scroll time
 * on a 5 MB document). Headings are in document order and so are their tops, so
 * a binary search measures about log2(n) of them instead.
 */

import type { HeadingCollapseState } from "../editor/extensions/heading-collapse";

/**
 * The positions of headings that sit inside a collapsed section, so they are
 * not drawn. Same rule as the plugin's `sectionEnd`: a collapsed heading hides
 * everything up to the next heading of its level or higher.
 *
 * Returns positions rather than indexes because the outline's list and the
 * plugin's list are not the same list (the outline stops at level 3).
 */
export function collapsedHeadingPositions(
  state: Pick<HeadingCollapseState, "headings" | "collapsed"> | undefined,
): Set<number> {
  const hidden = new Set<number>();
  if (!state || state.collapsed.size === 0) return hidden;
  let hiddenBelow: number | null = null;
  for (const h of state.headings) {
    if (hiddenBelow !== null && h.level > hiddenBelow) {
      hidden.add(h.pos);
      continue;
    }
    hiddenBelow = state.collapsed.has(h.hash) ? h.level : null;
  }
  return hidden;
}

/**
 * Index of the last visible heading whose top is at or above `threshold`, or -1.
 *
 * `topOf(i)` answers the heading's top on screen, `null` when it cannot be
 * measured (no box, or measuring it failed), and throws ONLY for a position
 * past the end of the document. Those come after an edit shortened the
 * document, so they are a suffix: a throw moves the upper bound down. Any
 * other failure must be a `null`, or one bad heading would hide every heading
 * after it. A `null` is stepped over towards the start; a run of them costs one
 * call each, which only an odd document has.
 */
export function sectionAtThreshold(
  count: number,
  isHidden: (index: number) => boolean,
  topOf: (index: number) => number | null,
  threshold: number,
): number {
  const visible: number[] = [];
  for (let i = 0; i < count; i++) if (!isHidden(i)) visible.push(i);

  let lo = 0;
  let hi = visible.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    // The nearest measurable heading at or before `mid`, within the window.
    let at = mid;
    let top: number | null = null;
    let stale = false;
    for (; at >= lo; at--) {
      try {
        top = topOf(visible[at]);
      } catch {
        stale = true;
        break;
      }
      if (top !== null) break;
    }
    if (stale) {
      hi = at - 1;
    } else if (top === null) {
      // Nothing measurable in [lo, mid].
      lo = mid + 1;
    } else if (top <= threshold) {
      found = visible[at];
      lo = mid + 1;
    } else {
      hi = at - 1;
    }
  }
  return found;
}
