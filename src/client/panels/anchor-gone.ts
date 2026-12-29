import type { Node as PmNode } from "@tiptap/pm/model";
import { cutsWord } from "../../shared/cuts-word";
import { isDetached } from "../../shared/detached";
import { type PmRangeResult, toFlatOffset } from "../../shared/positions/index";
import {
  isSnapshotTruncated,
  snapshotContradicts,
  snapshotSearchPrefix,
} from "../../shared/snapshot";
import type { Annotation } from "../../shared/types";
import { flatOffsetToPmPos, pmDocFlatText } from "../positions";

/** What the card says when {@link isTextGone}. */
export const goneText = (ann: Pick<Annotation, "type" | "suggestedText">): string =>
  `The text this ${ann.suggestedText !== undefined ? "suggestion" : ann.type} was on has changed or been removed.`;

/**
 * A reload took away the text a pending record was on (1.5). Only that: a record
 * whose own text the user edited is still where they left it. The reload that
 * brings the text back attaches it again (`touched-hunks.ts`).
 */
export const isTextGone = (ann: Annotation): boolean => ann.status === "pending" && isDetached(ann);

/** Where the record's text stands now, as whole words: of several places the nearest. */
function findText(ann: Annotation, flat: string): { from: number; to: number } | null {
  const text = snapshotSearchPrefix(ann);
  const distance = (at: number) => Math.abs(at - ann.range.from);
  let from = -1;
  for (let at = flat.indexOf(text); at !== -1; at = flat.indexOf(text, at + 1)) {
    if (cutsWord(flat, at, at + (isSnapshotTruncated(ann) ? 0 : text.length))) continue;
    // They come in order, so the first that is further away ends the search.
    if (from !== -1 && distance(at) >= distance(from)) break;
    from = at;
  }
  if (from === -1) return null;
  const length = isSnapshotTruncated(ann) ? ann.range.to - ann.range.from : 0;
  return { from, to: Math.min(flat.length, from + Math.max(length, text.length)) };
}

/**
 * Where a click on the card goes. `resolved` from stored offsets may cover other
 * text: then where its own text stands now, if it does. Null when a reload took
 * the text away.
 */
export function revealTarget(
  ann: Annotation,
  resolved: PmRangeResult,
  doc: PmNode,
): Pick<PmRangeResult, "from" | "to"> | null {
  if (resolved.method !== "flat") return resolved;
  if (isDetached(ann)) {
    // An accepted deletion leaves a point too, where the text was.
    return ann.status === "accepted" && ann.suggestedText === "" ? resolved : null;
  }
  // Accepting put the suggestion there on purpose.
  if (ann.status === "accepted" && ann.suggestedText !== undefined) return resolved;
  const flat = pmDocFlatText(doc);
  if (snapshotSearchPrefix(ann).trim() === "") return resolved;
  if (!snapshotContradicts(ann, flat.slice(ann.range.from, ann.range.to))) return resolved;
  const place = findText(ann, flat);
  if (!place) return resolved;
  return {
    from: flatOffsetToPmPos(doc, toFlatOffset(place.from)),
    to: flatOffsetToPmPos(doc, toFlatOffset(place.to)),
  };
}
