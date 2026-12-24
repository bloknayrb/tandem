/** Who-wrote-this colours around a put-back: the AI's go with its text, and return with it on undo. */

import type { Node as PmNode } from "@tiptap/pm/model";
import type * as Y from "yjs";
import { Y_MAP_AUTHORSHIP } from "../../../shared/constants";
import { withBrowser } from "../../../shared/origins";
import { toPmPos } from "../../../shared/positions/types";
import { anchorFlatRange } from "../../../shared/positions/ydoc";
import type { AuthorshipRange } from "../../../shared/types";
import { generateAuthorshipId } from "../../../shared/utils";
import { pmSelectionToFlat, relRangeToPmPositions } from "../../positions";
import type { PmRange } from "./put-back";

function stamp(
  ydoc: Y.Doc,
  doc: PmNode,
  span: PmRange,
  base: Pick<AuthorshipRange, "id" | "author" | "timestamp">,
): AuthorshipRange | null {
  if (span.from >= span.to) return null;
  const range = pmSelectionToFlat(doc, { from: toPmPos(span.from), to: toPmPos(span.to) });
  const relRange = anchorFlatRange(ydoc, range.from, range.to);
  return relRange && { ...base, range, relRange };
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
 * Take every colour off `ranges`, just before their text is replaced. Yjs keeps
 * the letters the old and new text share, so a colour left alone would show on
 * the user's own words as the AI's.
 */
export function clearColors(ydoc: Y.Doc, doc: PmNode, ranges: readonly PmRange[]): void {
  const map = ydoc.getMap(Y_MAP_AUTHORSHIP);
  const cuts = ranges.filter((r) => r.from < r.to).sort((a, b) => a.from - b.from);
  if (cuts.length === 0) return;
  const gone: string[] = [];
  const kept: AuthorshipRange[] = [];
  map.forEach((value, key) => {
    const entry = value as AuthorshipRange | undefined;
    const at = entry?.relRange && relRangeToPmPositions(ydoc, doc, entry.relRange);
    if (!entry || !at || !cuts.some((cut) => cut.from < at.to && at.from < cut.to)) return;
    gone.push(key);
    outside(at, cuts).forEach((span, i) => {
      const piece = stamp(ydoc, doc, span, { ...entry, id: i === 0 ? key : `${key}#${i}` });
      if (piece) kept.push(piece);
    });
  });
  if (gone.length === 0) return;
  withBrowser(ydoc, () => {
    for (const key of gone) map.delete(key);
    for (const entry of kept) map.set(entry.id, entry);
  });
}

/** Colour the text of a range as the AI's, one entry per text block. */
export function colorAsAi(ydoc: Y.Doc, doc: PmNode, range: PmRange): void {
  const entries: AuthorshipRange[] = [];
  doc.nodesBetween(range.from, range.to, (node, pos) => {
    if (!node.isTextblock) return true;
    const span = {
      from: Math.max(range.from, pos + 1),
      to: Math.min(range.to, pos + 1 + node.content.size),
    };
    const entry = stamp(ydoc, doc, span, {
      id: generateAuthorshipId("claude"),
      author: "claude",
      timestamp: Date.now(),
    });
    if (entry) entries.push(entry);
    return false;
  });
  if (entries.length === 0) return;
  const map = ydoc.getMap(Y_MAP_AUTHORSHIP);
  withBrowser(ydoc, () => {
    for (const entry of entries) map.set(entry.id, entry);
  });
}
