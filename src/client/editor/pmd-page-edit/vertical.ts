/**
 * Where each line's baseline lands vertically on an editable page (plan step
 * 4 §3): every line is placed by the length before it, a block's margin-top
 * for its first line and a block spacer's height for each later one. The
 * baselines are read back (each line's zero-size mark), never assumed from a
 * line-height.
 *
 * One pass corrects each length by its own line's miss relative to the line
 * before, so the corrections of one pass do not compound: a change to an
 * earlier length moves both lines of a later pair alike. The first line on a
 * page is placed absolutely, from the page's top. Lengths never go below
 * zero (plan §4: no negative spacer), so a browser-flow block above that has
 * grown pushes the lines below it down rather than overlapping them.
 *
 * Pure, CSS px throughout.
 */
import { snap64 } from "../../../shared/pmd/page-gaps.js";

export interface VLine {
  /** The page the line is on. */
  page: number;
  /** The record's baseline, from the page's top. */
  want: number;
  /** The baseline as read, from the page's top. */
  got: number;
  /** The length placing this line now (margin-top or spacer height). */
  length: number;
}

/** Each line's new length, for lines in page order (each page's lines by baseline). */
export function verticalPass(lines: readonly VLine[], snapZoom: number): number[] {
  // How far this pass's earlier changes move a line: every length placed
  // before it in flow moves it by that length's change. A line placed from
  // the line before cancels that shift (both move alike); a page's first
  // line, placed from the page's top, must count it, or each pass would
  // settle one page more than the last and a long document never settles.
  let shift = 0;
  return lines.map((l, i) => {
    // The first line on a page from the page's top: a miss carried from the
    // page before (a length held at zero there) is absorbed by this one.
    const prev = lines[i - 1]?.page === l.page ? lines[i - 1] : undefined;
    const miss = prev ? l.want - prev.want - (l.got - prev.got) : l.want - (l.got + shift);
    if (!Number.isFinite(miss)) return l.length;
    const next = Math.max(0, snap64(l.length + miss, snapZoom));
    shift += next - l.length;
    return next;
  });
}

/** The worst baseline miss of the lines judged, as read, CSS px. */
export function worstBaseline(lines: readonly VLine[], judged?: readonly boolean[]): number {
  return lines.reduce(
    (w, l, i) => (judged && !judged[i] ? w : Math.max(w, Math.abs(l.want - l.got))),
    0,
  );
}

/** A block in browser flow (edited since the layout, or new): where it is, and the page it sits on. */
export interface Disturber {
  at: number;
  page: number;
}

/**
 * Which lines the bound judges. A block in browser flow can only push the
 * lines after it down (no length goes below zero), so until the next layout
 * the lines after it on its page are not judged; nor is the rest of any later
 * page whose first line it pushed past what that page's top could absorb.
 * Every other line is (plan §7: a pass past the bound ends the mode).
 */
export function judgedLines(
  lines: readonly (VLine & { pos: number })[],
  disturbers: readonly Disturber[],
): boolean[] {
  const pushed = new Set<number>();
  return lines.map((l, i) => {
    const before = disturbers.filter((d) => d.at < l.pos);
    if (before.length === 0) return true;
    if (before.some((d) => d.page === l.page)) return false;
    const first = lines[i - 1]?.page !== l.page;
    if (first && l.length === 0 && l.got > l.want) pushed.add(l.page);
    return !pushed.has(l.page);
  });
}
