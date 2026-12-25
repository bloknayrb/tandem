/**
 * Putting an AI's direct edit back, as one local ProseMirror transaction.
 *
 * The rule, from the shared locator: an edit is put back only where the
 * document still reads exactly as the AI left it. It is checked twice, once in
 * the Y.Doc (which finds the place) and once in the ProseMirror document (which
 * is what gets replaced), so a mismatch between the two refuses rather than
 * cutting the wrong text.
 */

import { Fragment, Node as PmNode, type Schema, Slice } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import type * as Y from "yjs";
import { createLocator, type Place, whereabouts } from "../../../shared/direct-edits/locate";
import {
  type DirectEditRecord,
  type NodeJson,
  signature,
} from "../../../shared/direct-edits/record";

export interface PmRange {
  from: number;
  to: number;
}

/** One edit waiting for the user, and where it is now. */
export interface ReviewItem {
  record: DirectEditRecord;
  /** Where to put it back; null when its text changed or it was too large to keep. */
  range: PmRange | null;
  /** Where to scroll to, also for one that can't be put back. */
  near: PmRange | null;
}

/** A place in the Y.Doc as ProseMirror positions. The two trees have the same shape. */
export function pmRangeOf(doc: PmNode, place: Place): PmRange | null {
  let node = doc;
  let start = 0; // Where `node`'s content begins.
  const skip = (children: number) => {
    let size = 0;
    for (let i = 0; i < children; i++) size += node.child(i).nodeSize;
    return size;
  };
  for (const index of place.path) {
    if (index >= node.childCount) return null;
    start += skip(index) + 1;
    node = node.child(index);
  }
  if (place.kind === "inline") {
    if (!node.isTextblock || place.to > node.content.size) return null;
    return { from: start + place.from, to: start + place.to };
  }
  if (node.isTextblock || place.to > node.childCount) return null;
  return { from: start + skip(place.from), to: start + skip(place.to) };
}

/** The content of a range that lies within one parent. */
function rangeJson(doc: PmNode, { from, to }: PmRange): NodeJson[] {
  const $from = doc.resolve(from);
  const offset = $from.parentOffset;
  return ($from.parent.content.cut(offset, offset + to - from).toJSON() ?? []) as NodeJson[];
}

/** Every record with its place, in document order; those with no place at all come last. */
export function findItems(
  doc: PmNode,
  ydoc: Y.Doc,
  records: readonly DirectEditRecord[],
): ReviewItem[] {
  const locate = createLocator(ydoc);
  const items = records.map((record): ReviewItem => {
    const place = locate(record);
    const range = place && pmRangeOf(doc, place);
    if (range && signature(rangeJson(doc, range)) === signature(record.after)) {
      return { record, range, near: range };
    }
    const about = whereabouts(ydoc, record);
    return { record, range: null, near: about && pmRangeOf(doc, about) };
  });
  const at = (item: ReviewItem) => item.near?.from ?? Number.POSITIVE_INFINITY;
  return items.sort((a, b) => {
    const [x, y] = [at(a), at(b)];
    return x === y ? a.record.at - b.record.at : x - y;
  });
}

/** Stored content as nodes, or null when this editor's schema can't hold it. */
function toFragment(schema: Schema, nodes: readonly NodeJson[]): Fragment | null {
  try {
    const parsed = nodes.map((json) => PmNode.fromJSON(schema, json));
    for (const node of parsed) node.check();
    return Fragment.from(parsed);
  } catch {
    return null;
  }
}

/**
 * The node in `range` when only its own settings changed (a ticked box, a
 * heading level), so its text, and every anchor in it, can be left alone.
 */
function changedSettings(tr: Transaction, range: PmRange, content: Fragment): PmNode | null {
  const now = tr.doc.resolve(range.from).nodeAfter;
  if (content.childCount !== 1 || !now || now.isText) return null;
  const only = content.child(0);
  const same = now.nodeSize === range.to - range.from && now.content.eq(only.content);
  return same ? only : null;
}

/** Delete `range`, and with it every parent it fills that can't be left empty. */
function deleteWithEmptyParents(tr: Transaction, range: PmRange): boolean {
  const $from = tr.doc.resolve(range.from);
  if (range.from !== $from.start() || range.to !== $from.end()) return false;
  for (let depth = $from.depth; depth > 0; depth--) {
    const parent = $from.node(depth - 1);
    const index = $from.index(depth - 1);
    if (parent.canReplace(index, index + 1)) {
      tr.delete($from.before(depth), $from.after(depth));
      return true;
    }
    if (parent.childCount > 1) return false;
  }
  const empty = tr.doc.type.contentMatch.defaultType?.createAndFill();
  if (!empty) return false;
  tr.replaceWith(0, tr.doc.content.size, empty);
  return true;
}

/** Replace one range in `tr` with what was there before the AI's edit. Null, and no step, if it can't. */
function putBackOne(
  tr: Transaction,
  range: PmRange,
  before: readonly NodeJson[],
): "text" | "settings" | null {
  const content = toFragment(tr.doc.type.schema, before);
  if (!content) return null;
  const only = changedSettings(tr, range, content);
  if (only) {
    tr.setNodeMarkup(range.from, only.type, only.attrs, only.marks);
    return "settings";
  }
  const $from = tr.doc.resolve(range.from);
  const $to = tr.doc.resolve(range.to);
  if ($from.parent.canReplace($from.index(), $to.indexAfter(), content)) {
    // Not `replaceWith`: an exact slice is never fitted somewhere else.
    tr.replace(range.from, range.to, new Slice(content, 0, 0));
    return "text";
  }
  return content.size === 0 && deleteWithEmptyParents(tr, range) ? "text" : null;
}

/** An edit that went back in, and whether its text did or only its block's settings. */
export interface PutBack {
  record: DirectEditRecord;
  range: PmRange;
  changed: "text" | "settings";
}

/**
 * Put `items` back in `tr`, last one first so the earlier positions stay true.
 * Returns the ones that went in. Two edits can end up over the same words; the
 * second is left out, since it would replace what the first just restored.
 */
export function putBackInto(tr: Transaction, items: readonly ReviewItem[]): PutBack[] {
  const done: PutBack[] = [];
  const lastFirst = items
    .filter((item) => item.range && item.record.before)
    .sort((a, b) => b.range!.from - a.range!.from || b.range!.to - a.range!.to);
  for (const { record, range } of lastFirst) {
    const { from, to } = range!;
    const last = done.at(-1)?.range;
    if (last && (to > last.from || (from === last.from && last.to === last.from))) continue;
    // Deleting an emptied parent can reach back past the start of an edit.
    const start = tr.mapping.mapResult(from, -1);
    if (start.deleted || start.pos !== from || to > tr.doc.content.size) continue;
    try {
      const changed = putBackOne(tr, range!, record.before!);
      if (changed) done.push({ record, range: range!, changed });
    } catch (err) {
      console.warn("[direct-edits] An edit could not be put back:", err);
    }
  }
  return done;
}
