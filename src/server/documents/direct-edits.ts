/**
 * Recording an AI's direct edits, so the user can step through them and put
 * each one back (Settings, "Review the AI's direct edits").
 *
 * An edit tool calls {@link beginDirectEdit} before its first write and the
 * function it returns after its last, with no await between. The region is
 * remembered by its start and by its distance from the end of its parent, so
 * the second call finds what the edit left there without being told.
 *
 * **Overlapping edits become one record.** Two records over the same text would
 * have put-backs that fight, so the region first grows over every earlier
 * record it touches, and "before" is the region with those edits undone.
 *
 * Recording must never fail an edit: everything here is caught and logged.
 */

import type * as Y from "yjs";
import {
  CTRL_ROOM,
  Y_MAP_DIRECT_EDITS,
  Y_MAP_REVIEW_DIRECT_EDITS,
  Y_MAP_USER_AWARENESS,
} from "../../shared/constants.js";
import {
  anchorsFor,
  contains,
  createCopyFinder,
  createLocator,
  elementJson,
  inlineJson,
  nodeJson,
  type Place,
  placeJson,
  surroundings,
} from "../../shared/direct-edits/locate.js";
import {
  type DirectEditRecord,
  directEditsOf,
  MAX_DIRECT_EDIT_BYTES,
  MAX_DIRECT_EDITS,
  MAX_DIRECT_EDITS_BYTES,
  type NodeJson,
  signature,
} from "../../shared/direct-edits/record.js";
import { withMcp } from "../../shared/origins.js";
import { childrenOf, getElementTextLength, isTextblockName } from "../../shared/positions/ydoc.js";
import { generateDirectEditId } from "../../shared/utils.js";
import { sizeIfOver } from "../../shared/yjs-state-size.js";
import { getDocument, MAX_DOCUMENT_STATE_BYTES } from "../yjs/provider.js";

/** Finishes a recording once the edit is in the document. */
export type FinishDirectEdit = () => void;

const NOTHING: FinishDirectEdit = () => {};

interface Located {
  record: DirectEditRecord;
  place: Place;
}

/** Whether the user asked for it. Anything but a stored `true` is off. */
export function reviewsDirectEdits(): boolean {
  const ctrl = getDocument(CTRL_ROOM);
  return ctrl?.getMap(Y_MAP_USER_AWARENESS).get(Y_MAP_REVIEW_DIRECT_EDITS) === true;
}

function lengthOf(place: Pick<Place, "kind" | "parent">): number {
  return place.kind === "inline"
    ? getElementTextLength(place.parent as Y.XmlElement)
    : childrenOf(place.parent).length;
}

/**
 * Whether an edit to `region` cannot be kept apart from an earlier one in the
 * same parent. Side by side is fine unless one of them left a gap, which is
 * known only by the neighbours the other one changes.
 */
function entangled(region: Place, place: Place, leavesGap: boolean): boolean {
  if (leavesGap || place.from === place.to) {
    return region.from <= place.to && place.from <= region.to;
  }
  return region.from < place.to && place.from < region.to;
}

/** `region` grown over the earlier edits it cannot be separated from, and which those are. */
function growOver(region: Place, earlier: Located[], leavesGap: boolean) {
  let grown = region;
  const taken = new Set<Located>();
  for (let again = true; again; ) {
    again = false;
    for (const item of earlier) {
      if (taken.has(item)) continue;
      const { place } = item;
      if (place.parent === grown.parent) {
        if (!entangled(grown, place, leavesGap && grown.parent === region.parent)) continue;
        const from = Math.min(grown.from, place.from);
        grown = { ...grown, from, to: Math.max(grown.to, place.to) };
      } else if (contains(place, grown)) grown = place;
      else if (!contains(grown, place)) continue;
      taken.add(item);
      again = true;
    }
  }
  return { grown, taken: [...taken] };
}

/** A range of `parent` as JSON, with the `taken` edits in it undone. Null when it can't be written. */
function undoneJson(place: Place, taken: Located[]): NodeJson[] | null {
  const here = taken
    .filter((item) => item.place.parent === place.parent)
    .sort((a, b) => a.place.from - b.place.from || a.place.to - b.place.to);
  const out: NodeJson[] = [];
  let at = place.from;
  for (const { place: edit, record } of here) {
    const between = plainJson({ ...place, from: at, to: edit.from }, taken);
    if (!between || !record.before) return null;
    out.push(...between, ...record.before);
    at = edit.to;
  }
  const rest = plainJson({ ...place, from: at }, taken);
  return rest && [...out, ...rest];
}

/** A range holding no edit directly; edits deeper inside its blocks are still undone. */
function plainJson(place: Place, taken: Located[]): NodeJson[] | null {
  if (place.kind === "inline") return inlineJson(place.parent, place.from, place.to);
  const out: NodeJson[] = [];
  const children = childrenOf(place.parent);
  for (let i = place.from; i < place.to; i++) {
    const child = children[i] as Y.XmlElement;
    const path = [...place.path, i];
    const inside = taken.filter((item) => path.every((step, k) => item.place.path[k] === step));
    if (inside.length === 0) {
      const json = nodeJson(child);
      if (!json) return null;
      out.push(json);
      continue;
    }
    const kind = isTextblockName(child.nodeName) ? "inline" : "blocks";
    const whole = { kind, parent: child, path, from: 0 } as const;
    const content = undoneJson({ ...whole, to: lengthOf(whole) }, inside);
    if (!content) return null;
    out.push(elementJson(child, content));
  }
  return out;
}

const sizeOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

/**
 * The record as it is kept: without its text once it, or the document's edits
 * together, are too big, or it would take the document past what can be synced.
 */
function withinLimits(
  doc: Y.Doc,
  record: DirectEditRecord,
  others: DirectEditRecord[],
): DirectEditRecord {
  const size = sizeOf(record);
  const total = others.reduce((sum, other) => sum + sizeOf(other), size);
  const small = size <= MAX_DIRECT_EDIT_BYTES && total <= MAX_DIRECT_EDITS_BYTES;
  if (small && sizeIfOver(doc, size, MAX_DOCUMENT_STATE_BYTES) === null) return record;
  const { anchors: _none, ...rest } = record;
  return { ...rest, before: null, after: [], prev: "", next: "" };
}

function begin(doc: Y.Doc, region: Place, leavesGap: boolean): FinishDirectEdit {
  const earlier: Located[] = [];
  const locate = createLocator(doc);
  for (const record of directEditsOf(doc)) {
    const place = locate(record);
    if (place) earlier.push({ record, place });
  }
  const { grown, taken } = growOver(region, earlier, leavesGap);
  const before = undoneJson(grown, taken);
  if (!before) return NOTHING;
  const tail = lengthOf(grown) - grown.to;
  const found = new Set(earlier.map((item) => item.record.id));

  return () => {
    const place = { ...grown, to: lengthOf(grown) - tail };
    const after = placeJson(place);
    if (!after) return;
    const map = doc.getMap(Y_MAP_DIRECT_EDITS);
    const gone = new Set(taken.map((item) => item.record.id));
    let others = directEditsOf(doc).filter((record) => !gone.has(record.id));
    if (signature(before) === signature(after) || others.length >= MAX_DIRECT_EDITS) {
      withMcp(doc, () => gone.forEach((id) => map.delete(id)));
      return;
    }
    const id = taken[0]?.record.id ?? generateDirectEditId();
    const record: DirectEditRecord = {
      id,
      kind: place.kind,
      at: Date.now(),
      before,
      after,
      ...surroundings(place),
      anchors: anchorsFor(place),
    };
    const copiesOf = createCopyFinder(doc);
    const alike = others.filter((other) => signature(other.after) === signature(after));
    // An earlier edit whose text the user had changed can read like itself again
    // through this one. It would claim the same words, so it goes.
    const locateNow = createLocator(doc, copiesOf);
    for (const other of alike) {
      const claimed = found.has(other.id) ? null : locateNow(other);
      if (claimed?.parent === place.parent && entangled(place, claimed, false)) gone.add(other.id);
    }
    others = others.filter((other) => !gone.has(other.id));
    if (copiesOf(record).length > 1) record.twin = true;
    withMcp(doc, () => {
      for (const old of gone) map.delete(old);
      map.set(id, withinLimits(doc, record, others));
      for (const other of alike) {
        if (gone.has(other.id) || other.twin || copiesOf(other).length < 2) continue;
        map.set(other.id, { ...other, twin: true });
      }
    });
  };
}

/**
 * Start recording an edit to `region`. `leavesGap` says the edit only removes.
 * Call it once nothing can refuse the edit any more, and before its first write.
 */
export function beginDirectEdit(
  doc: Y.Doc,
  region: Place,
  opts: { leavesGap?: boolean } = {},
): FinishDirectEdit {
  if (!reviewsDirectEdits()) return NOTHING;
  try {
    const finish = begin(doc, region, opts.leavesGap === true);
    return () => {
      try {
        finish();
      } catch (err) {
        console.error("[direct-edits] An edit was not recorded:", err);
      }
    };
  } catch (err) {
    console.error("[direct-edits] An edit was not recorded:", err);
    return NOTHING;
  }
}
