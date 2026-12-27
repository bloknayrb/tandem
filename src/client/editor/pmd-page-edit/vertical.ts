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
  /** The record's baseline, from the page's top. */
  want: number;
  /** The baseline as read, from the page's top. */
  got: number;
  /** The length placing this line now (margin-top or spacer height). */
  length: number;
}

/** Each line's new length, for lines in page order (one page). */
export function verticalPass(lines: readonly VLine[], snapZoom: number): number[] {
  return lines.map((l, i) => {
    const prev = lines[i - 1];
    const miss = prev ? l.want - prev.want - (l.got - prev.got) : l.want - l.got;
    if (!Number.isFinite(miss)) return l.length;
    return Math.max(0, snap64(l.length + miss, snapZoom));
  });
}

/** The worst baseline miss of a page as read, CSS px. */
export function worstBaseline(lines: readonly VLine[]): number {
  return lines.reduce((w, l) => Math.max(w, Math.abs(l.want - l.got)), 0);
}
