import type { Node as PmNode } from "@tiptap/pm/model";
import { isDetached } from "../../shared/detached";
import { type PmRangeResult, toFlatOffset } from "../../shared/positions/index";
import { snapshotContradicts, snapshotSearchPrefix } from "../../shared/snapshot";
import type { Annotation } from "../../shared/types";
import { flatOffsetToPmPos, pmDocFlatText } from "../positions";

/** What the card says when {@link isTextGone}. */
export const goneText = (ann: Pick<Annotation, "type" | "suggestedText">): string =>
  `The text this ${ann.suggestedText !== undefined ? "suggestion" : ann.type} was on has changed or been removed.`;

const HEADING_PREFIX = /^#{1,6} /;

/**
 * Matches `text` whatever its blocks have become since: a paragraph made a
 * heading gains a prefix, and a line break inside it reads as a space. Text that
 * began a heading still begins its line. Null for text without either, which can
 * only stand there as it is.
 */
function looseMatcher(text: string): RegExp | null {
  const lines = text.split("\n").map((line) => line.replace(HEADING_PREFIX, ""));
  if (lines.length === 1 && lines[0] === text) return null;
  const escaped = lines.map((line) => line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const start = HEADING_PREFIX.test(text) ? "^(?:#{1,6} )?" : "";
  return new RegExp(start + escaped.join("[\\n ](?:#{1,6} )?"), "gm");
}

function* occurrences(text: string, flat: string): Generator<{ from: number; to: number }> {
  let found = false;
  for (let at = flat.indexOf(text); at !== -1; at = flat.indexOf(text, at + 1)) {
    found = true;
    yield { from: at, to: at + text.length };
  }
  const loose = found ? null : looseMatcher(text);
  for (const match of loose ? flat.matchAll(loose) : []) {
    if (match[0]) yield { from: match.index, to: match.index + match[0].length };
  }
}

/**
 * Where the text of a record whose stored offsets cover something else stands
 * now: of several places the nearest. When a reload took the text away, a copy
 * elsewhere is not it (the server's remap refused it). Its return can only be the
 * one place there is, from where the change began, which is where the record was
 * left, to the end of that line: a sentence changed on disk and changed back.
 */
function findText(ann: Annotation, flat: string): { from: number; to: number } | null {
  let nearest: { from: number; to: number } | null = null;
  const distance = (at: number) => Math.abs(at - ann.range.from);
  const detached = isDetached(ann);
  const left = ann.range.from;
  const returned = (place: { from: number; to: number }) =>
    place.to >= left && !flat.slice(left, place.from).includes("\n");
  for (const place of occurrences(snapshotSearchPrefix(ann), flat)) {
    if (detached && (nearest || !returned(place))) return null;
    // They come in order, so the first that is further away ends the search.
    if (nearest && distance(place.from) >= distance(nearest.from)) break;
    nearest = place;
  }
  return nearest;
}

/** The stored offsets hold other text than the record was made on. */
const isElsewhere = (ann: Annotation, flat: string): boolean =>
  snapshotSearchPrefix(ann).trim() !== "" &&
  snapshotContradicts(ann, flat.slice(ann.range.from, ann.range.to));

/**
 * The text a pending record was on is no longer in the document (1.5).
 *
 * Only a record without an anchor is judged. One with an anchor sits on what the
 * user made of its text, and an anchor that stopped resolving (a paragraph made
 * a heading) says nothing about the text. A reload is what takes anchors away.
 * Nor is a record without a snapshot: there is nothing to compare.
 */
export function isTextGone(ann: Annotation, flatText: () => string): boolean {
  if (ann.status !== "pending" || ann.relRange || !ann.range) return false;
  const flat = flatText();
  // An editor still filling up holds nothing yet; only the server detaches.
  if (flat === "") return isDetached(ann);
  return isElsewhere(ann, flat) && findText(ann, flat) === null;
}

/**
 * Where a click on the card goes. `resolved` from stored offsets may cover other
 * text: then where its own text stands now, or null when that can't be told.
 */
export function revealTarget(
  ann: Annotation,
  resolved: PmRangeResult,
  doc: PmNode,
): Pick<PmRangeResult, "from" | "to"> | null {
  if (resolved.method !== "flat") return resolved;
  // Accepting put the suggestion there on purpose, until a reload took it away.
  if (ann.status === "accepted" && ann.suggestedText !== undefined && !isDetached(ann))
    return resolved;
  const flat = pmDocFlatText(doc);
  if (!isElsewhere(ann, flat)) return resolved;
  const place = findText(ann, flat);
  return (
    place && {
      from: flatOffsetToPmPos(doc, toFlatOffset(place.from)),
      to: flatOffsetToPmPos(doc, toFlatOffset(place.to)),
    }
  );
}
