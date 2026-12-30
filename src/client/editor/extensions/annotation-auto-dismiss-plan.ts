/**
 * The planning half of auto-dismiss on deleted text
 * (`annotation-auto-dismiss.ts` holds the design notes, the writes and the
 * plugin): which records a local edit or an undo took the whole text of, and
 * where a remembered record's text came back. Pure apart from reading the
 * Y.Doc and the annotations map.
 */

import type { Node as PmNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { Mapping, type StepMap } from "@tiptap/pm/transform";
import * as Y from "yjs";
import type { DocumentRange, RelativeRange } from "../../../shared/positions/types";
import { toFlatOffset, toPmPos } from "../../../shared/positions/types";
import { anchorFlatRange } from "../../../shared/positions/ydoc";
import { findRetypedSpan } from "../../../shared/retype";
import { sanitizeAnnotation } from "../../../shared/sanitize";
import type { Annotation } from "../../../shared/types";
import {
  type PmAnchorLookup,
  pmAnchorLookup,
  pmDocFlatText,
  pmPosToFlatOffset,
  relRangeToPmPositions,
} from "../../positions";
import { changesNodes } from "./block-structure";

/** Yjs exports no name for a transaction's delete set. */
export type DeleteSet = Y.Transaction["deleteSet"];

/** A record this tab dismissed or moved, kept so its own Ctrl+Z or a retype can bring it back. */
export interface Remembered {
  /**
   * Every anchor the record has had here, newest first: an undo may restore
   * the text of any of them (delete, retype, Ctrl+Z, Ctrl+Z walks back two).
   */
  rels: RelativeRange[];
  /** The annotated text (flat projection) the deletion took. */
  text: string;
  /**
   * Wider texts the record held before (its whole `textSnapshot`; the text
   * before a keystroke-by-keystroke deletion began): an undo or a retype may
   * bring any of them back, not only the last character a Backspace took.
   */
  alts: string[];
}

/** How many past anchors a memo keeps; a longer undo walk loses the oldest. */
const MAX_RELS = 8;

/** How many records a tab remembers at once. */
const MAX_MEMOS = 16;

/** Every text a memo will recognise, widest first. */
export function memoTexts(memo: Remembered): string[] {
  return [...new Set([memo.text, ...memo.alts])]
    .filter((t) => t.length > 0)
    .sort((a, b) => b.length - a.length);
}

/** Set `key` as the most recent entry, forgetting the oldest past MAX_MEMOS. */
export function bounded<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  for (const oldest of map.keys()) {
    if (map.size <= MAX_MEMOS) break;
    map.delete(oldest);
  }
}

/** `memo` with `rel` added in front (a text it does not know starts a new memo). */
export function remembered(
  memo: Remembered | undefined,
  rel: RelativeRange,
  text: string,
  alts: readonly string[] = [],
): Remembered {
  const known = memo ? memoTexts(memo) : [];
  const continues = known.includes(text) || alts.some((a) => known.includes(a));
  const older = memo && continues ? memo.rels.filter((r) => r !== rel) : [];
  const wider = [...alts, ...(memo && continues ? [memo.text, ...memo.alts] : [])];
  return {
    rels: [rel, ...older].slice(0, MAX_RELS),
    text,
    alts: [...new Set(wider)].filter((a) => a !== text).slice(0, 4),
  };
}

/**
 * Whether `[from, to)` holds any content, not just block boundaries: a range
 * that spanned two paragraphs still spans their boundary tokens once all its
 * text is gone. A leaf (an image, a break) counts as content.
 */
export function hasContent(doc: PmNode, from: number, to: number): boolean {
  return from < to && doc.textBetween(from, to, "", "\ufffc").length > 0;
}

export type AutoDismissStep =
  /**
   * The edit deleted the record's whole text: dismiss it (`at`: where it was,
   * flat, in the new doc; `snapshot`: its whole `textSnapshot`).
   */
  | {
      kind: "dismiss";
      id: string;
      rel: RelativeRange;
      text: string;
      at: number;
      snapshot?: string;
    }
  /**
   * The edit changed part of the record's text: `text` is what it held
   * before; `shrink`, whether it only lost characters (a Backspace run).
   */
  | { kind: "seen"; id: string; text: string; shrink: boolean }
  /** The edit replaced the text with itself: keep it, anchored to the new copy. */
  | { kind: "keep"; id: string; range: DocumentRange; text: string }
  /**
   * The edit changed the blocks around the text (Enter, a join, a heading or a
   * list), which is still at `range`. y-prosemirror may have put it there as new
   * items, which no anchor follows. `was`: the text before.
   */
  | { kind: "rebuilt"; id: string; range: DocumentRange; was: string };

function deletesSomething(trs: readonly Transaction[]): boolean {
  for (const tr of trs) {
    for (const map of tr.mapping.maps) {
      let deleted = false;
      map.forEach((oldStart, oldEnd) => {
        if (oldEnd > oldStart) deleted = true;
      });
      if (deleted) return true;
    }
  }
  return false;
}

/** Whether any step of the batch changes `[from, to]` or a position at its edges. */
export function touchesSpan(maps: readonly StepMap[], from: number, to: number): boolean {
  let a = from;
  let b = to;
  for (const map of maps) {
    let hit = false;
    map.forEach((oldStart, oldEnd) => {
      if (oldStart <= b && oldEnd >= a) hit = true;
    });
    if (hit) return true;
    a = map.map(a, -1);
    b = map.map(b, 1);
  }
  return false;
}

/**
 * Whether any character of `[from, to)` survives the batch. Decided by
 * coverage rather than by mapping the two ends: a step's map ignores `assoc`
 * at its own boundaries, so typing over exactly the selected text maps the
 * ends apart (to either side of the new text) although every old character
 * is gone.
 */
export function survives(
  maps: readonly StepMap[],
  newDoc: PmNode,
  from: number,
  to: number,
): boolean {
  let pieces: Array<[number, number]> = [[from, to]];
  for (const map of maps) {
    const deleted: Array<[number, number]> = [];
    map.forEach((oldStart, oldEnd) => {
      if (oldEnd > oldStart) deleted.push([oldStart, oldEnd]);
    });
    const next: Array<[number, number]> = [];
    for (const [a, b] of pieces) {
      let start = a;
      for (const [ds, de] of deleted) {
        if (de <= start || ds >= b) continue;
        if (ds > start) next.push([start, ds]);
        start = Math.max(start, de);
      }
      if (start < b) next.push([start, b]);
    }
    pieces = next.map(([a, b]) => [map.map(a, 1), map.map(b, -1)]);
    if (pieces.length === 0) return false;
  }
  return pieces.some(([a, b]) => hasContent(newDoc, a, b));
}

/**
 * The top-level blocks of `oldDoc` the batch changed, widened by one on each
 * side (a join or split touches its neighbour), as an inclusive index span;
 * null when the documents are equal.
 */
function touchedBlocks(oldDoc: PmNode, newDoc: PmNode): [number, number] | null {
  const start = oldDoc.content.findDiffStart(newDoc.content);
  if (start === null) return null;
  const diffEnd = oldDoc.content.findDiffEnd(newDoc.content);
  // The two scans overlap where identical blocks repeat, and the change can
  // then sit anywhere among them: judge every block rather than guess.
  if (!diffEnd || diffEnd.a < start || diffEnd.b < start) return [0, oldDoc.childCount];
  const end = diffEnd.a;
  const index = (pos: number) =>
    oldDoc.resolve(Math.min(Math.max(pos, 0), oldDoc.content.size)).index(0);
  return [Math.max(0, index(Math.min(start, end)) - 1), index(Math.max(start, end)) + 1];
}

/**
 * The top-level block span a stored range sits in, read from the Y.Doc
 * without mapping to ProseMirror; null when either end cannot be placed, so
 * the caller judges the record the slow way.
 */
function storedBlocks(
  ydoc: Y.Doc,
  fragment: Y.XmlFragment,
  indexOf: Map<unknown, number>,
  rel: RelativeRange,
): [number, number] | null {
  const block = (json: unknown): number | null => {
    let abs: Y.AbsolutePosition | null;
    try {
      abs = Y.createAbsolutePositionFromRelativePosition(
        Y.createRelativePositionFromJSON(json),
        ydoc,
      );
    } catch {
      return null;
    }
    if (!abs) return null;
    if (abs.type === fragment) return abs.index;
    let type: Y.AbstractType<unknown> | null = abs.type;
    while (type?._item && type._item.parent !== fragment) {
      type = type._item.parent as Y.AbstractType<unknown>;
    }
    return (type && indexOf.get(type)) ?? null;
  };
  const from = block(rel.fromRel);
  const to = block(rel.toRel);
  return from === null || to === null ? null : [Math.min(from, to), Math.max(from, to)];
}

/** What judging one record against a `local` batch needs, computed lazily. */
class LocalBatch {
  readonly fragment: Y.XmlFragment;
  readonly maps: StepMap[];
  readonly mapping: Mapping;
  private readonly lookup: PmAnchorLookup;
  private indexOfCache?: Map<unknown, number>;
  private oldFlatCache?: string;
  private newFlatCache?: string;
  private insertedCache?: DocumentRange[];

  constructor(
    readonly ydoc: Y.Doc,
    readonly trs: readonly Transaction[],
    readonly oldDoc: PmNode,
    readonly newDoc: PmNode,
    readonly touched: [number, number],
    readonly structural: boolean,
  ) {
    // The Y.Doc's top-level children are the old document's blocks, in order.
    this.fragment = ydoc.getXmlFragment("default");
    this.maps = trs.flatMap((tr) => tr.mapping.maps);
    this.mapping = new Mapping(this.maps);
    this.lookup = pmAnchorLookup(ydoc, oldDoc);
  }

  get indexOf(): Map<unknown, number> {
    this.indexOfCache ??= new Map(this.fragment.toArray().map((child, i) => [child, i]));
    return this.indexOfCache;
  }
  get oldFlat(): string {
    this.oldFlatCache ??= pmDocFlatText(this.oldDoc);
    return this.oldFlatCache;
  }
  get newFlat(): string {
    this.newFlatCache ??= pmDocFlatText(this.newDoc);
    return this.newFlatCache;
  }
  get inserted(): DocumentRange[] {
    this.insertedCache ??= insertedFlatRanges(this.trs, this.newDoc);
    return this.insertedCache;
  }

  /**
   * A record wholly in blocks the batch left alone cannot have lost its text:
   * skipped before any mapping, so a deleting keystroke in a large, heavily
   * annotated document does not scale with every record.
   */
  outOfReach(rel: RelativeRange): boolean {
    const span = storedBlocks(this.ydoc, this.fragment, this.indexOf, rel);
    return span !== null && (span[1] < this.touched[0] || span[0] > this.touched[1]);
  }

  flatText(doc: PmNode, flat: string, live: { from: number; to: number }): string {
    return flat.slice(
      pmPosToFlatOffset(doc, toPmPos(live.from)),
      pmPosToFlatOffset(doc, toPmPos(live.to)),
    );
  }

  /** Part of the text changed: what it was, so a Backspace run is undone or retyped whole. */
  partialChange(key: string, live: { from: number; to: number }): AutoDismissStep | null {
    const { oldDoc, newDoc, mapping } = this;
    const before = oldDoc.textBetween(live.from, live.to, "\n", "\ufffc");
    const from = mapping.map(live.from, 1);
    const to = mapping.map(live.to, -1);
    const after = from < to ? newDoc.textBetween(from, to, "\n", "\ufffc") : "";
    if (after === before) return null;
    return {
      kind: "seen",
      id: key,
      text: this.flatText(oldDoc, this.oldFlat, live),
      shrink: before.includes(after),
    };
  }

  /** The whole text went: kept on an identical copy, or dismissed. */
  lost(
    ann: Annotation,
    rel: RelativeRange,
    live: { from: number; to: number },
  ): AutoDismissStep | null {
    const { oldDoc, newDoc, mapping } = this;
    const text = this.flatText(oldDoc, this.oldFlat, live);
    if (text.length === 0) return null;
    // Whatever this batch inserted where the text was lies between the two
    // ends mapped outward. Failing that, the identical text inserted anywhere
    // else by the same batch is the text moved (a drag), not deleted.
    // Where the text recurs in the replacement, the copy nearest where it sat
    // keeps it (positions before the edit are unchanged by it).
    const region = {
      from: pmPosToFlatOffset(newDoc, toPmPos(mapping.map(live.from, -1))),
      to: pmPosToFlatOffset(newDoc, toPmPos(mapping.map(live.to, 1))),
    };
    const near = pmPosToFlatOffset(oldDoc, toPmPos(live.from));
    const kept =
      findIn(this.newFlat, text, region, near) ?? movedTo(this.newFlat, text, this.inserted);
    if (kept) return { kind: "keep", id: ann.id, range: kept, text };
    const whole = wholeSnapshot(ann);
    return {
      kind: "dismiss",
      id: ann.id,
      rel,
      text,
      at: region.from,
      ...(whole ? { snapshot: whole } : {}),
    };
  }

  /** Where the text is now, for an edit that may have rebuilt the block it is in. */
  rebuilt(ann: Annotation, live: { from: number; to: number }): AutoDismissStep | null {
    if (!this.structural) return null;
    // The bias of an anchor's ends: text put in at either edge stays outside.
    const from = this.mapping.map(live.from, 1);
    const to = this.mapping.map(live.to, -1);
    if (!hasContent(this.newDoc, from, to)) return null;
    const range = {
      from: pmPosToFlatOffset(this.newDoc, toPmPos(from)),
      to: pmPosToFlatOffset(this.newDoc, toPmPos(to)),
    };
    const was = this.flatText(this.oldDoc, this.oldFlat, live);
    // Accepting Claude's suggestion replaces the whole span, and without a whole
    // snapshot nothing would refuse it once the user's own new paragraph or heading
    // is inside. Such a span is not stretched over the change.
    const checked = ann.textSnapshot !== undefined && !ann.textSnapshotTruncated;
    if (ann.author === "claude" && !checked && this.newFlat.slice(range.from, range.to) !== was) {
      return null;
    }
    return { kind: "rebuilt", id: ann.id, range, was };
  }

  judge(key: string, value: unknown): (AutoDismissStep | null)[] {
    // Cheap raw pre-filter before the sanitize allocation: this runs on every
    // deleting keystroke.
    const raw = value as Partial<Annotation> | undefined;
    if (!raw || raw.status !== "pending" || !raw.relRange || this.outOfReach(raw.relRange)) {
      return [];
    }
    const ann = { ...sanitizeAnnotation(raw as Annotation, () => {}), id: key };
    const rel = ann.relRange;
    if (ann.status !== "pending" || !rel) return [];
    const live = relRangeToPmPositions(this.ydoc, this.oldDoc, rel, this.lookup);
    // Unresolvable or already collapsed before this edit: not ours to judge
    // (decision 7, and the reviewer's "earlier remote deletion" case).
    if (!live || !hasContent(this.oldDoc, live.from, live.to)) return [];
    return survives(this.maps, this.newDoc, live.from, live.to)
      ? [this.partialChange(key, live), this.rebuilt(ann, live)]
      : [this.lost(ann, rel, live)];
  }
}

/**
 * Plan for a `local` batch, read while the Y.Doc still holds the pre-edit
 * state. Pure apart from reading `ydoc` and `annotations`.
 */
export function planLocalDeletion(
  ydoc: Y.Doc,
  annotations: Y.Map<unknown>,
  trs: readonly Transaction[],
  oldDoc: PmNode,
  newDoc: PmNode,
): AutoDismissStep[] {
  if (annotations.size === 0) return [];
  const structural = trs.some(changesNodes);
  if (!structural && !deletesSomething(trs)) return [];
  const touched = touchedBlocks(oldDoc, newDoc);
  if (!touched) return [];
  const batch = new LocalBatch(ydoc, trs, oldDoc, newDoc, touched, structural);
  const steps: AutoDismissStep[] = [];
  annotations.forEach((value, key) => {
    for (const step of batch.judge(key, value)) if (step) steps.push(step);
  });
  return steps;
}

/** Where `text` sits inside `region` of `flat` (nearest `near`, if given), as a flat range. */
function findIn(
  flat: string,
  text: string,
  region: DocumentRange,
  near?: number,
): DocumentRange | null {
  const at = findRetypedSpan(
    text,
    flat.slice(region.from, region.to),
    near === undefined ? undefined : near - region.from,
  );
  return at === null
    ? null
    : { from: toFlatOffset(region.from + at), to: toFlatOffset(region.from + at + text.length) };
}

/** How many copies of the text inside the undone region `findRebuilt` checks. */
const MAX_REBUILT_TRIES = 8;

/**
 * The flat range of `newDoc` an undo or redo changed, widened to whole
 * top-level blocks (y-prosemirror rebuilds a block at a time); null when the
 * documents are equal.
 */
export function undoneRegion(oldDoc: PmNode, newDoc: PmNode): DocumentRange | null {
  const start = newDoc.content.findDiffStart(oldDoc.content);
  if (start === null) return null;
  const size = newDoc.content.size;
  const diffEnd = newDoc.content.findDiffEnd(oldDoc.content);
  // Overlapping scans (repeated identical blocks): the whole document.
  if (!diffEnd || diffEnd.a < start || diffEnd.b < start) {
    return { from: toFlatOffset(0), to: pmPosToFlatOffset(newDoc, toPmPos(size)) };
  }
  const end = diffEnd.a;
  const lo = newDoc.resolve(Math.min(Math.max(Math.min(start, end), 0), size));
  const hi = newDoc.resolve(Math.min(Math.max(start, end), size));
  const from = lo.depth > 0 ? lo.before(1) : lo.pos;
  const to = hi.depth > 0 ? hi.after(1) : hi.pos;
  return {
    from: pmPosToFlatOffset(newDoc, toPmPos(from)),
    to: pmPosToFlatOffset(newDoc, toPmPos(to)),
  };
}

/**
 * A copy of `text` inside `region` that this undo rebuilt (`createdSince`),
 * nearest `near` first. An older copy sitting in the same block is not it.
 */
export function findRebuilt(
  ydoc: Y.Doc,
  flat: string,
  text: string,
  region: DocumentRange,
  near: number,
  since: number,
): DocumentRange | null {
  if (text.length === 0) return null;
  const starts: number[] = [];
  const slice = flat.slice(region.from, region.to);
  for (let i = slice.indexOf(text); i !== -1; i = slice.indexOf(text, i + 1)) {
    starts.push(region.from + i);
  }
  starts.sort((a, b) => Math.abs(a - near) - Math.abs(b - near));
  for (const at of starts.slice(0, MAX_REBUILT_TRIES)) {
    const span = { from: toFlatOffset(at), to: toFlatOffset(at + text.length) };
    if (createdSince(ydoc, span, since)) return span;
  }
  return null;
}

/** The first inserted range holding `text` whole. */
function movedTo(
  flat: string,
  text: string,
  inserted: readonly DocumentRange[],
): DocumentRange | null {
  for (const r of inserted) {
    const found = findIn(flat, text, r);
    if (found) return found;
  }
  return null;
}

/** Flat ranges, in `newDoc`, that a `local` batch inserted. */
export function insertedFlatRanges(trs: readonly Transaction[], newDoc: PmNode): DocumentRange[] {
  const maps = trs.flatMap((tr) => tr.mapping.maps);
  const out: DocumentRange[] = [];
  maps.forEach((map, i) => {
    const rest = new Mapping(maps.slice(i + 1));
    map.forEach((_os, _oe, newStart, newEnd) => {
      if (newEnd <= newStart) return;
      out.push({
        from: pmPosToFlatOffset(newDoc, toPmPos(rest.map(newStart, -1))),
        to: pmPosToFlatOffset(newDoc, toPmPos(rest.map(newEnd, 1))),
      });
    });
  });
  return out;
}

/**
 * Where a remembered record's text has been typed back, at its collapse point,
 * overlapping text this batch inserted. Read AFTER the Y.Doc caught up.
 */
export function findRetype(
  ydoc: Y.Doc,
  doc: PmNode,
  flat: string,
  memo: Remembered,
  inserted: readonly DocumentRange[],
  pasteOfCut = false,
): DocumentRange | null {
  if (inserted.length === 0) return null;
  // Only the widest text: the first character typed back is not "f" restored,
  // it is the start of "fox" coming back.
  const known = memoTexts(memo);
  const texts = known.filter((t) => !known.some((k) => k !== t && k.includes(t)));
  for (const rel of memo.rels) {
    const at = relRangeToPmPositions(ydoc, doc, rel);
    if (!at || hasContent(doc, at.from, at.to)) continue;
    const p = pmPosToFlatOffset(doc, at.from);
    for (const text of texts) {
      const n = text.length;
      for (const start of [p, p - n]) {
        if (start < 0) continue;
        const span = { from: toFlatOffset(start), to: toFlatOffset(start + n) };
        if (flat.slice(span.from, span.to) !== text) continue;
        if (inserted.some((r) => r.from < span.to && r.to > span.from)) return span;
      }
    }
  }
  return pasteOfCut ? findPasted(flat, texts, inserted) : null;
}

/**
 * Pasted back elsewhere, as a drag keeps it: only for a record a CUT
 * dismissed, in a paste, and only an insertion that IS the text (give or take
 * surrounding whitespace), never one containing it. An IME commit,
 * autocomplete or a paste after a plain delete is not this.
 */
function findPasted(
  flat: string,
  texts: readonly string[],
  inserted: readonly DocumentRange[],
): DocumentRange | null {
  for (const text of texts) {
    if (text.length < 2) continue;
    for (const r of inserted) {
      const slice = flat.slice(r.from, r.to);
      if (slice.trim() !== text) continue;
      const from = r.from + slice.indexOf(text);
      return { from: toFlatOffset(from), to: toFlatOffset(from + text.length) };
    }
  }
  return null;
}

/**
 * For an `undo` batch: the restored span of a remembered record, if one of its
 * known texts is back there, widened to the widest known text around it (the
 * anchor a Backspace run left covers only its last character).
 */
export function findUndone(
  ydoc: Y.Doc,
  doc: PmNode,
  memo: Remembered,
): { range: DocumentRange; text: string } | null {
  let flat: string | undefined;
  const texts = memoTexts(memo);
  for (const rel of memo.rels) {
    const at = relRangeToPmPositions(ydoc, doc, rel);
    if (!at || at.from >= at.to) continue;
    const from = pmPosToFlatOffset(doc, at.from);
    const to = pmPosToFlatOffset(doc, at.to);
    flat ??= pmDocFlatText(doc);
    const back = flat.slice(from, to);
    if (!texts.includes(back)) continue;
    for (const text of texts) {
      // An occurrence of `text` holding the restored span.
      const region = {
        from: toFlatOffset(Math.max(0, to - text.length)),
        to: toFlatOffset(from + text.length),
      };
      const range = findIn(flat, text, region, from);
      if (range && range.from <= from && range.to >= to) return { range, text };
    }
  }
  return null;
}

/**
 * Whether every character of `span` is one this tab's undo or redo just
 * created (Yjs redoes deleted text as new items): text it rebuilt, as opposed
 * to an older copy that merely sits nearby.
 */
export function createdSince(ydoc: Y.Doc, span: DocumentRange, since: number): boolean {
  const rel = anchorFlatRange(ydoc, span.from, span.to);
  if (!rel) return false;
  const fresh = (json: unknown) => {
    const item = Y.createRelativePositionFromJSON(json).item;
    return item !== null && item.client === ydoc.clientID && item.clock >= since;
  };
  return fresh(rel.fromRel) && fresh(rel.toRel);
}

/**
 * Whether the character one end of an anchor points at was deleted by the
 * Yjs transaction whose delete set is `ds`. An undo or redo applies exact Yjs
 * operations (no diff), and y-sync renders it into ProseMirror as one
 * whole-document replace, so the steps say nothing; this does. A record whose
 * text went earlier points at a character deleted then, not in `ds`, so it is
 * not judged again.
 */
function deletedIn(ds: DeleteSet, end: unknown): boolean {
  try {
    // An end at the edge of a block names the block, not a character.
    const { item, type } = Y.createRelativePositionFromJSON(end);
    const at = item ?? type;
    return at !== null && Y.isDeleted(ds, at);
  } catch {
    return false;
  }
}

export interface UndoCandidate {
  id: string;
  rel: RelativeRange;
  /** Its start went, and no text is left inside its anchor. */
  collapsed: boolean;
  /** Only its end went: what it still covers. */
  left: { from: number; to: number } | null;
  /**
   * Where to look for text an undo rebuilt: its live anchor's collapse point,
   * else its stored flat `range.from` (browser edits never refresh that).
   */
  near: number;
  /** Its `textSnapshot`, when whole. */
  snapshot?: string;
}

/** A record's `textSnapshot`, when it is all of its text. */
const wholeSnapshot = (ann: Annotation): string | undefined =>
  ann.textSnapshot && !ann.textSnapshotTruncated ? ann.textSnapshot : undefined;

const isEmptied = (doc: PmNode, live: { from: number; to: number } | null): boolean =>
  !live || !hasContent(doc, live.from, live.to);

/**
 * For an `undo` batch: the pending records whose text this undo or redo
 * began removing (a character at either end went), read AFTER the Y.Doc and the
 * view caught up (both already hold the post-undo state when
 * `appendTransaction` runs).
 */
export function planUndoDeletion(
  ydoc: Y.Doc,
  annotations: Y.Map<unknown>,
  doc: PmNode,
  ds: DeleteSet,
  lookup: PmAnchorLookup,
): UndoCandidate[] {
  const out: UndoCandidate[] = [];
  annotations.forEach((value, key) => {
    const raw = value as Partial<Annotation> | undefined;
    if (!raw || raw.status !== "pending" || !raw.relRange) return;
    const ann = sanitizeAnnotation(raw as Annotation, () => {});
    const rel = ann.relRange;
    if (ann.status !== "pending" || !rel) return;
    const startGone = deletedIn(ds, rel.fromRel);
    if (!startGone && !deletedIn(ds, rel.toRel)) return;
    const live = relRangeToPmPositions(ydoc, doc, rel, lookup);
    // One end went in this undo, or both. When the start did, whether the rest
    // went too is the caller's call (a move's anchor need not collapse cleanly
    // when its copy is removed).
    const collapsed = startGone && isEmptied(doc, live);
    // A browser-made record carries no snapshot: read what the undo took
    // from the deleted Yjs items themselves (the UndoManager keeps them).
    const whole = wholeSnapshot(ann);
    const snapshot = whole ?? (collapsed ? itemText(ydoc, rel) : undefined);
    out.push({
      id: key,
      rel,
      collapsed,
      left: startGone ? null : live,
      near: live ? pmPosToFlatOffset(doc, live.from) : ann.range.from,
      ...(snapshot ? { snapshot } : {}),
    });
  });
  return out;
}

/** Longest text `itemText` reads; a longer record is not judged by it. */
const MAX_ITEM_TEXT = 2000;

/** The text an anchor held just before the undo `ds` and `since` describe, when both ends sit in one text type. */
export function heldBefore(
  ydoc: Y.Doc,
  rel: RelativeRange,
  undo: { ds: DeleteSet; since: number },
): string | undefined {
  return itemText(ydoc, rel, (item, clock) =>
    item.deleted
      ? Y.isDeleted(undo.ds, Y.createID(item.id.client, clock))
      : item.id.client !== ydoc.clientID || clock < undo.since,
  );
}

/**
 * The text a relRange's own Yjs items hold, deleted or not, when both ends
 * sit in one text type: what the record covered before an undo took it.
 * `held`: only the characters it answers true for.
 */
export function itemText(
  ydoc: Y.Doc,
  rel: RelativeRange,
  held?: (item: Y.Item, clock: number) => boolean,
): string | undefined {
  const holds = (item: Y.Item, id: Y.ID) =>
    item.id.client === id.client &&
    id.clock >= item.id.clock &&
    id.clock < item.id.clock + item.length;
  try {
    const fromId = Y.createRelativePositionFromJSON(rel.fromRel).item;
    const toId = Y.createRelativePositionFromJSON(rel.toRel).item;
    if (!fromId || !toId) return undefined;
    let item: Y.Item | null = Y.getItem(ydoc.store, fromId) as Y.Item;
    const parent = item.parent;
    let out = "";
    while (item && item.parent === parent && out.length <= MAX_ITEM_TEXT) {
      const end = holds(item, toId);
      if (item.content instanceof Y.ContentString) {
        const start = holds(item, fromId) ? fromId.clock - item.id.clock : 0;
        const stop = end ? toId.clock - item.id.clock + 1 : item.length;
        const { str } = item.content;
        if (!held) out += str.slice(start, stop);
        else for (let i = start; i < stop; i++) if (held(item, item.id.clock + i)) out += str[i];
      }
      if (end) return out || undefined;
      item = item.right;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * A record a browser auto-dismiss took (raw read: no sanitize on the hot
 * path). Claude's own `tandem_edit` dismissal (`resolvedBy: "claude"`) is
 * not this tab's to bring back by a retype or an undo.
 */
export function isTextDeleted(value: unknown): boolean {
  const raw = value as Partial<Annotation> | undefined;
  return (
    raw?.status === "dismissed" &&
    raw.dismissReason === "text-deleted" &&
    raw.resolvedBy !== "claude"
  );
}
