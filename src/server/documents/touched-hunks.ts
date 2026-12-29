import { cutsWord } from "../../shared/cuts-word.js";
import { isDetached } from "../../shared/detached.js";
import { type DocumentRange, toFlatOffset } from "../../shared/positions/types.js";
import { isSnapshotTruncated } from "../../shared/snapshot.js";
import { splitsSurrogatePair } from "../../shared/surrogates.js";
import type { Annotation } from "../../shared/types.js";

/** One changed region: old `[oldFrom, oldTo)` became new `[newFrom, newTo)`. */
export interface Hunk {
  oldFrom: number;
  oldTo: number;
  newFrom: number;
  newTo: number;
}

/** Is `range` a point for a record that has text: its text is gone from there? */
export const lostText = (ann: Annotation, range: DocumentRange): boolean =>
  isDetached({ ...ann, range, relRange: undefined });

/**
 * An insertion or deletion whose edges cut words, moved back to where they do
 * not, if the same change can be said that way: "brown bread" losing "brown " and
 * losing "own br" are one text, but a comment on "brown" is gone in the first and
 * on the "br" of "bread" in the second. `within` is the hunk it was narrowed from.
 */
export function atWordEdge(h: Hunk, within: Hunk, oldText: string, newText: string): Hunk {
  const deletion = h.newFrom === h.newTo;
  if (!deletion && h.oldFrom !== h.oldTo) return h;
  const [text, from, to] = deletion ? [oldText, h.oldFrom, h.oldTo] : [newText, h.newFrom, h.newTo];
  const cuts = (a: number, b: number) =>
    cutsWord(text, a, b) || splitsSurrogatePair(text, a) || splitsSurrogatePair(text, b);
  const room = h.oldFrom - within.oldFrom;
  let back = 0;
  while (cuts(from - back, to - back)) {
    back++;
    if (back > room || text[from - back] !== text[to - back]) return h;
  }
  return {
    oldFrom: h.oldFrom - back,
    oldTo: h.oldTo - back,
    newFrom: h.newFrom - back,
    newTo: h.newTo - back,
  };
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

/**
 * A detached record back on its text, as it was before. A person's own comment
 * is made without a `textSnapshot`; the detach gave it one, and kept, it would
 * let Claude's later rewrite in the thread be accepted over the comment. The few
 * made with one lose it too, which only refuses such an Accept.
 */
export function returned(ann: Annotation): Annotation {
  if (ann.author !== "user") return ann;
  const {
    textSnapshot: _text,
    textSnapshotTruncated: _truncated,
    textSnapshotBreaks: _breaks,
    ...rest
  } = ann;
  return rest as Annotation;
}
