/** Who-wrote-this colours around a put-back: the AI's go with its text, and return with it on undo. */

import type { Node as PmNode } from "@tiptap/pm/model";
import type * as Y from "yjs";
import { Y_MAP_AUTHORSHIP } from "../../../shared/constants";
import { withBrowser } from "../../../shared/origins";
import { toPmPos } from "../../../shared/positions/types";
import { anchorFlatRange } from "../../../shared/positions/ydoc";
import type { AuthorshipRange } from "../../../shared/types";
import { pieceId } from "../../../shared/utils";
import { pmAnchorLookup, pmSelectionToFlat, relRangeToPmPositions } from "../../positions";
import type { PmRange } from "./put-back";

/** One of the AI's colours inside an edit, as offsets from the edit's start. */
export interface ColorPiece extends PmRange {
  id: string;
  timestamp: number;
}

function stamp(
  ydoc: Y.Doc,
  doc: PmNode,
  span: PmRange,
  base: Pick<AuthorshipRange, "id" | "timestamp">,
): AuthorshipRange | null {
  if (span.from >= span.to) return null;
  const range = pmSelectionToFlat(doc, { from: toPmPos(span.from), to: toPmPos(span.to) });
  const relRange = anchorFlatRange(ydoc, range.from, range.to);
  if (!relRange) return null;
  return { id: base.id, author: "claude", timestamp: base.timestamp, range, relRange };
}

/** The parts of `span` outside `cuts`, which are in document order. */
function outside(span: PmRange, cuts: readonly PmRange[]): PmRange[] {
  const parts: PmRange[] = [];
  let { from } = span;
  for (const cut of cuts) {
    if (cut.to <= from || cut.from >= span.to) continue;
    parts.push({ from, to: cut.from });
    from = cut.to;
  }
  parts.push({ from, to: span.to });
  return parts;
}

/**
 * Take the AI's colour off `ranges`, just before their text is replaced. Yjs
 * keeps the letters the old and new text share, so a colour left alone would
 * show on the user's own words as the AI's. The user's own colours stay: an
 * edit's range can hold words the AI never touched.
 *
 * Returns what was taken off each range, for {@link restoreColors}.
 */
export function clearColors(
  ydoc: Y.Doc,
  doc: PmNode,
  ranges: readonly PmRange[],
): Map<PmRange, ColorPiece[]> {
  const map = ydoc.getMap(Y_MAP_AUTHORSHIP);
  const cuts = ranges.filter((r) => r.from < r.to).sort((a, b) => a.from - b.from);
  const taken = new Map<PmRange, ColorPiece[]>(cuts.map((cut) => [cut, []]));
  if (cuts.length === 0) return taken;
  const gone: string[] = [];
  const kept = new Map<string, AuthorshipRange>();
  const lookup = pmAnchorLookup(ydoc, doc);
  map.forEach((value, key) => {
    const entry = value as AuthorshipRange | undefined;
    if (entry?.author !== "claude" || !entry.relRange) return;
    const at = relRangeToPmPositions(ydoc, doc, entry.relRange, lookup);
    const hit = at ? cuts.filter((cut) => cut.from < at.to && at.from < cut.to) : [];
    if (!at || hit.length === 0) return;
    gone.push(key);
    const { timestamp } = entry;
    for (const cut of hit) {
      const [from, to] = [Math.max(at.from, cut.from), Math.min(at.to, cut.to)];
      taken.get(cut)?.push({ id: key, timestamp, from: from - cut.from, to: to - cut.from });
    }
    outside(at, cuts).forEach((span, i) => {
      const id = i === 0 ? key : pieceId((other) => map.has(other) || kept.has(other), key, i);
      const piece = stamp(ydoc, doc, span, { id, timestamp });
      if (piece) kept.set(id, piece);
    });
  });
  if (gone.length === 0) return taken;
  withBrowser(ydoc, () => {
    for (const key of gone) map.delete(key);
    for (const [id, entry] of kept) map.set(id, entry);
  });
  return taken;
}

/** Put colours back on an edit that starts at `from` again. Returns the ids they now have. */
export function restoreColors(
  ydoc: Y.Doc,
  doc: PmNode,
  from: number,
  pieces: readonly ColorPiece[],
): string[] {
  const map = ydoc.getMap(Y_MAP_AUTHORSHIP);
  const entries = new Map<string, AuthorshipRange>();
  for (const { id: base, timestamp, ...span } of pieces) {
    const isTaken = (id: string) => map.has(id) || entries.has(id);
    const id = isTaken(base) ? pieceId(isTaken, base, 1) : base;
    const entry = stamp(
      ydoc,
      doc,
      { from: from + span.from, to: from + span.to },
      { id, timestamp },
    );
    if (entry) entries.set(id, entry);
  }
  withBrowser(ydoc, () => {
    for (const [id, entry] of entries) map.set(id, entry);
  });
  return [...entries.keys()];
}
