import { isDetached } from "../../shared/detached.js";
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

/**
 * Where a detached record's text came back, or `null`: a branch checked out and
 * left again. Its point is all that is left of its place, so the text must
 * occur once in what THIS reload changed there. Changed text only has to
 * overlap the match, because a narrowed hunk leaves out what both versions share.
 * A cut-off snapshot can't say where its text ended, so it stays detached.
 */
export function returnedRange(
  ann: Annotation,
  point: DocumentRange,
  hunks: readonly Hunk[],
  newText: string,
): DocumentRange | null {
  const text = ann.textSnapshot;
  if (!text || !isDetached(ann) || isSnapshotTruncated(ann)) return null;
  const touched = touchedHunks(point, hunks);
  if (!touched) return null;
  const [{ newFrom }, { newTo }] = touched;
  const next = (after: number) => {
    const at = newText.indexOf(text, after);
    return at < newTo ? at : -1;
  };
  const at = next(Math.max(0, newFrom - text.length + 1));
  if (at === -1 || next(at + 1) !== -1) return null;
  return { from: toFlatOffset(at), to: toFlatOffset(at + text.length) };
}
