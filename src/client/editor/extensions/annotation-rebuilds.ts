/**
 * What auto-dismiss (`annotation-auto-dismiss.ts`) remembers of a record it
 * re-anchored because its block was rebuilt (Enter, a join, a heading), so an
 * undo or redo puts the record back on exactly its own words.
 */

import type { Node as PmNode } from "@tiptap/pm/model";
import * as Y from "yjs";
import type { DocumentRange, RelativeRange } from "../../../shared/positions/types";
import { toFlatOffset } from "../../../shared/positions/types";
import { type PmAnchorLookup, pmPosToFlatOffset, relRangeToPmPositions } from "../../positions";
import { hasContent } from "./annotation-auto-dismiss-plan";

/** The anchors one record lost to rebuilt blocks, newest last, with the text each held. */
export interface Rebuilds {
  /** What its present anchor held when it was made. */
  now: string;
  past: { rel: RelativeRange; text: string }[];
}

/** How many past anchors {@link Rebuilds} keeps, for a long walk back through undo. */
const MAX_PAST = 64;

/** How many records {@link Rebuilds} are kept of: Enter in a long list rebuilds every item after it. */
export const MAX_REBUILT = 1000;

/** `known` after its anchor `rel`, which held `was`, was replaced by one holding `now`. */
export function rebuiltFrom(
  known: Rebuilds | undefined,
  rel: RelativeRange,
  was: string,
  now: string,
): Rebuilds {
  return { now, past: [...(known?.past ?? []), { rel, text: was }].slice(-MAX_PAST) };
}

/**
 * Whether the characters at both ends of an anchor are in the document, an undo's
 * new copies included. One that was deleted leaves its end wherever the text
 * before it stops, so the range can be wider than the anchor ever was.
 */
function standing(ydoc: Y.Doc, rel: RelativeRange): boolean {
  return [rel.fromRel, rel.toRel].every((end) => {
    try {
      const { item: char, type } = Y.createRelativePositionFromJSON(end);
      let id = char ?? type;
      while (id) {
        const item = Y.getItem(ydoc.store, id);
        if (!(item instanceof Y.Item)) return false;
        if (!item.redone) return !item.deleted;
        id = Y.createID(item.redone.client, item.redone.clock + id.clock - item.id.clock);
      }
      return false;
    } catch {
      return false;
    }
  });
}

/**
 * Where an undo or redo put a rebuilt record's words. In this tab Yjs follows an
 * old anchor into the text its undo restored, so the anchor itself is exact: the
 * newest one holding the text it held, else (something was typed into it since)
 * the newest one holding any text. `around`: only one that still covers this.
 */
export function findPast(
  ydoc: Y.Doc,
  doc: PmNode,
  flat: string,
  known: Rebuilds,
  lookup: PmAnchorLookup,
  around: { from: number; to: number } | null,
): { range: DocumentRange; text: string } | null {
  let some: { range: DocumentRange; text: string } | null = null;
  for (const { rel, text } of [...known.past].reverse()) {
    const at = relRangeToPmPositions(ydoc, doc, rel, lookup);
    if (!at || (around && (at.from > around.from || at.to < around.to))) continue;
    if (!hasContent(doc, at.from, at.to)) continue;
    const range = { from: pmPosToFlatOffset(doc, at.from), to: pmPosToFlatOffset(doc, at.to) };
    const held = flat.slice(range.from, range.to);
    if (held === text) return { range, text };
    if (!some && standing(ydoc, rel)) some = { range, text: held };
  }
  return some;
}

/**
 * Where a rebuilt record's words are when an undo or redo left none of its anchors
 * on them: a text it held, in the document once, as it was before. With a second
 * copy, or one gone, nothing says that what is left is its own.
 */
export function onlyCopy(
  { now, past }: Rebuilds,
  before: string,
  after: string,
): { range: DocumentRange; text: string } | null {
  const once = (flat: string, text: string) => flat.indexOf(text) === flat.lastIndexOf(text);
  for (const text of new Set([now, ...past.map((p) => p.text).reverse()])) {
    const at = text ? after.indexOf(text) : -1;
    if (at < 0 || !once(after, text) || !before.includes(text) || !once(before, text)) continue;
    return { range: { from: toFlatOffset(at), to: toFlatOffset(at + text.length) }, text };
  }
  return null;
}
