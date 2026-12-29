import { type DocumentRange, toFlatOffset } from "../../shared/positions/types.js";
import { isSnapshotTruncated } from "../../shared/snapshot.js";
import type { Annotation } from "../../shared/types.js";

/** One changed region: old `[oldFrom, oldTo)` became new `[newFrom, newTo)`. */
export interface Hunk {
  oldFrom: number;
  oldTo: number;
  newFrom: number;
  newTo: number;
}

/**
 * The hunks a range touches, first and last, for the probe window. A non-empty
 * hunk touches when it overlaps the range; an insertion when it falls strictly
 * inside it; and a point inside a hunk touches that hunk.
 */
export function touchedHunks(range: DocumentRange, hunks: readonly Hunk[]): [Hunk, Hunk] | null {
  let first: Hunk | null = null;
  let last: Hunk | null = null;
  const { from: f, to: t } = range;
  for (const h of hunks) {
    const touches =
      f === t
        ? h.oldFrom <= f && f <= h.oldTo
        : h.oldFrom === h.oldTo
          ? f < h.oldFrom && h.oldFrom < t
          : h.oldFrom < t && h.oldTo > f;
    if (!touches) continue;
    first ??= h;
    last = h;
  }
  return first && last ? [first, last] : null;
}

/** A change longer than this no longer says where in it the text belongs. */
const MAX_RETURN_SPAN = 2000;

const WORD = /[\p{L}\p{N}_]/u;

/** Is `[from, to)` cut out of the middle of a word at either end? */
const cutsWord = (text: string, from: number, to: number): boolean =>
  [from, to].some((at) => WORD.test(text.charAt(at - 1)) && WORD.test(text.charAt(at)));

/**
 * What THIS reload changed at a detached record's point, or `null` when nothing:
 * its text's new range if it came back there (a branch checked out and left
 * again), else the point where the change starts.
 *
 * It came back when a pending record's text stands once, as whole words, in a
 * change small enough to be called its place. The change only has to overlap it,
 * because a narrowed hunk leaves out what both versions share. A cut-off
 * snapshot can't say where its text ended, so it stays detached.
 */
export function detachedPlace(
  ann: Annotation,
  point: DocumentRange,
  hunks: readonly Hunk[],
  newText: string,
): DocumentRange | null {
  const touched = touchedHunks(point, hunks);
  if (!touched) return null;
  const [{ newFrom }, { newTo }] = touched;
  const stay = { from: toFlatOffset(newFrom), to: toFlatOffset(newFrom) };
  const text = ann.textSnapshot;
  if (!text || ann.status !== "pending" || isSnapshotTruncated(ann)) return stay;
  if (newTo - newFrom > MAX_RETURN_SPAN) return stay;
  const next = (after: number) => {
    const at = newText.indexOf(text, after);
    return at < newTo ? at : -1;
  };
  const at = next(Math.max(0, newFrom - text.length + 1));
  if (at === -1 || next(at + 1) !== -1 || cutsWord(newText, at, at + text.length)) return stay;
  return { from: toFlatOffset(at), to: toFlatOffset(at + text.length) };
}
