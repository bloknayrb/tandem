/**
 * Option C of the lists-and-quotes plan (the coordinator's pick, 01-01, not
 * Bryan's): while a new item is typed, the items below it move down in the
 * browser's flow, but the page's drawing still shows their bullets and
 * numbers where they were. Until the next layout's drawings arrive, those
 * markers are papered over rather than left beside the wrong item.
 *
 * Which markers: every paired or flowing leaf's after the edit's first
 * change, before the edit or after it (an item the edit moved, as by Tab, is
 * paired no longer), on the first page among them, and only when that can be
 * the edit's own page (a later page's lines are placed from its own top, so
 * they do not move). Later lists move too, not only the edited one.
 * The server gives each leaf its marker's box (`RunBlock.markers`, thousandths
 * of a point on the page); a box of another shape is skipped. A task item's
 * checkbox is drawn as rects; the server gives their union as its box.
 */
import type { Node as PmNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { AttrStep } from "@tiptap/pm/transform";
import type { EditorView } from "@tiptap/pm/view";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import type { RunBlock } from "../../utils/pmd-runs.js";
import { ordinalOf } from "./block-ids.js";
import { syncStepMap } from "./block-remap.js";
import { touchedRanges } from "./changed-blocks.js";
import { type AppliedLayout, pairedBlocks } from "./layout-decorations.js";
import { layerOf, type PageCover, type Underlay } from "./underlay.js";

/** Thousandths of a point to CSS px. */
export const PX = 96 / 72 / 1000;
/** CSS px a cover reaches past its marker's box on each side. */
export const COVER_PAD = 1;

/** The covers for the markers `tr` moved away from their items, in CSS px per page. */
export function movedMarkers(
  tr: Transaction,
  applied: AppliedLayout,
  flowing: ReadonlyMap<string, number | null> = new Map(),
): PageCover[] {
  const first = firstChange(tr);
  if (first === null) return [];
  const [fromBefore, from] = first;
  const to = attrOnlyEnd(tr);
  const byOrdinal = new Map(applied.blocks.map((b) => [b.ordinal, b]));
  const paired = pairedMoved(tr, applied, fromBefore, from, to);
  const moved = paired.moved;
  const editPage = Math.min(paired.editPage, flowingEditPage(tr, applied, flowing, from));
  // A flowing item's marker stays drawn too (PR 3027 review 9, finding 3).
  for (const [prefix, pos] of flowing) {
    const ordinal = pos !== null && pos >= from && pos < to ? ordinalOf(applied, prefix) : null;
    const pages = ordinal === null ? [] : markersOf(byOrdinal.get(ordinal)).map((x) => x.page);
    if (ordinal !== null && pages.length > 0) moved.set(ordinal, Math.min(...pages));
  }
  if (moved.size === 0) return [];
  const page = Math.min(...moved.values());
  // Only the edit's own page moves: past it, a later page's lines do not
  // (PR 3027 review 9, finding 2).
  if (page > editPage) return [];
  const out: PageCover[] = [];
  for (const ordinal of moved.keys())
    for (const box of markersOf(byOrdinal.get(ordinal))) if (box.page === page) out.push(box);
  return out;
}

/**
 * The last page, as last laid out, of the flowing leaf the edit at `from`
 * lies in, or Infinity: past it, lines do not move (PR 3027 review 14, finding 2).
 */
function flowingEditPage(
  tr: Transaction,
  applied: AppliedLayout,
  flowing: ReadonlyMap<string, number | null>,
  from: number,
): number {
  for (const [prefix, pos] of flowing) {
    const node = pos !== null && pos < from ? tr.doc.nodeAt(pos) : null;
    if (!node || pos === null || from >= pos + node.nodeSize) continue;
    const at = ordinalOf(applied, prefix);
    const end = at === null ? undefined : applied.models.get(at)?.lines.at(-1)?.page;
    if (end !== undefined) return end;
  }
  return Infinity;
}

/**
 * The paired leaves after the change, as they stand now and as they stood
 * (an item the edit itself moved, as by Tab, is no longer paired, and its
 * marker moved too), each with its first page; and the last page the edit
 * can be on when it lies in a paired leaf: where that leaf ends. An edit in
 * any other leaf can be on any page (a collapsed table before it may span
 * several), so it sets no bound (PR 3027 review 10, finding 2).
 */
function pairedMoved(
  tr: Transaction,
  applied: AppliedLayout,
  fromBefore: number,
  from: number,
  to: number,
): { moved: Map<number, number>; editPage: number } {
  const moved = new Map<number, number>();
  let editPage = Infinity;
  for (const b of pairedBlocks(tr.before, applied)) {
    const lines = b.model.lines;
    const end = lines[lines.length - 1]?.page;
    if (b.pos >= fromBefore && b.pos < to) moved.set(b.ordinal, lines[0]?.page ?? Infinity);
    // Strictly inside: a change starting where a leaf ends (y-sync's first
    // change, after the last unchanged leaf) is in the next one, whose page
    // may be later (PR 3027 review 13, finding 1).
    // Only the leaf holding the change: past `to` (an attribute change's
    // end), a leaf is after it, not its page (merge review of PR 3027).
    else if (end !== undefined && b.pos < fromBefore && fromBefore < b.pos + b.nodeSize)
      editPage = end;
  }
  for (const b of pairedBlocks(tr.doc, applied))
    if (b.pos >= from && b.pos < to) moved.set(b.ordinal, b.model.lines[0]?.page ?? Infinity);
  return { moved, editPage };
}

/**
 * Where a transaction that changes attributes alone (a task ticked, by the
 * checkbox or a collaborator, or an undone tick) changes the document, from
 * the first node that differs to the last; null when it adds, removes or
 * retypes anything.
 */
function attrSpan(tr: Transaction): [number, number] | null {
  const start = tr.before.content.findDiffStart(tr.doc.content);
  const end = tr.before.content.findDiffEnd(tr.doc.content);
  if (start == null || !end || end.a !== end.b || end.a <= start) return null;
  const same =
    tr.before.textBetween(start, end.a, "\n", "\ufffc") ===
    tr.doc.textBetween(start, end.b, "\n", "\ufffc");
  // A paragraph made a heading, or a heading's level changed, keeps size and
  // text but changes height: a retype, not attributes (merge review of PR 3027).
  return same && kinds(tr.before, start, end.a) === kinds(tr.doc, start, end.b)
    ? [start, end.b]
    : null;
}

/** The kinds of the nodes from `from` to `to`, with a heading's level. */
function kinds(doc: PmNode, from: number, to: number): string {
  const out: string[] = [];
  doc.nodesBetween(from, to, (n) => {
    out.push(n.type.name === "heading" ? `heading${n.attrs.level}` : n.type.name);
  });
  return out.join(",");
}

/**
 * Where a change of attributes alone ends (a checkbox ticked, a list's start
 * changed), or Infinity: nothing after it moves, as nothing is added, removed
 * or retyped (PR 3027 review 23, finding 2). Only the changed nodes' markers
 * are covered then: a list's start renumbers its own items, no others.
 */
function attrOnlyEnd(tr: Transaction): number {
  if (tr.doc.content.size !== tr.before.content.size) return Infinity;
  // Local or from y-sync: the checkbox's own click replaces the item's
  // markup (a ReplaceAroundStep), not only an AttrStep.
  const span = attrSpan(tr);
  if (span) return span[1];
  let end = -1;
  if (tr.getMeta(ySyncPluginKey) !== undefined) {
    let same = true;
    syncStepMap(tr.before, tr.doc).forEach((fromA, toA, fromB, toB) => {
      same &&=
        toA - fromA === toB - fromB &&
        tr.before.textBetween(fromA, toA, "\n", "\ufffc") ===
          tr.doc.textBetween(fromB, toB, "\n", "\ufffc");
      end = Math.max(end, toB);
    });
    return same && end >= 0 ? end : Infinity;
  }
  for (const [i, step] of tr.steps.entries()) {
    if (!(step instanceof AttrStep)) return Infinity;
    const node = tr.docs[i].nodeAt(step.pos);
    if (!node) return Infinity;
    end = Math.max(end, tr.mapping.slice(i).map(step.pos + node.nodeSize));
  }
  return end >= 0 ? end : Infinity;
}

/**
 * Where `tr` first changes the document, before it and after it. A y-sync
 * transaction's one step spans the whole document, so its change is read
 * from the leaves it left alike (`syncStepMap`) instead.
 */
export function firstChange(tr: Transaction): [number, number] | null {
  if (tr.getMeta(ySyncPluginKey) !== undefined) {
    // A change of attributes alone leaves every leaf alike, so `syncStepMap`
    // puts it past the last leaf (merge review of PR 3027): read it from
    // the nodes themselves.
    const span = attrSpan(tr);
    if (span) return [span[0], span[0]];
    let out: [number, number] | null = null;
    syncStepMap(tr.before, tr.doc).forEach((fromA, _toA, fromB) => {
      out ??= [fromA, fromB];
    });
    return out;
  }
  const ranges = touchedRanges(tr.mapping, tr.steps);
  if (ranges.length === 0) return null;
  const from = Math.min(...ranges.map(([a]) => a));
  return [tr.mapping.invert().map(from, -1), from];
}

function markersOf(block: RunBlock | undefined): PageCover[] {
  const out: PageCover[] = [];
  for (const m of block?.markers ?? []) {
    if (!Array.isArray(m) || m.length !== 5 || !m.every(Number.isFinite)) continue;
    const [page, left, right, top, bottom] = m;
    if (!Number.isInteger(page) || page < 0 || right <= left || bottom <= top) continue;
    // A pixel more on every side: a drawn stroke's anti-aliased edge (a
    // checkbox's frame) shows past its exact box.
    out.push({
      page,
      left: left * PX - COVER_PAD,
      top: top * PX - COVER_PAD,
      width: (right - left) * PX + 2 * COVER_PAD,
      height: (bottom - top) * PX + 2 * COVER_PAD,
    });
  }
  return out;
}

/** Papers over the markers `tr` moved, on `view`'s drawings (none when no layer is shown). */
export function coverMovedMarkers(
  view: EditorView,
  tr: Transaction,
  applied: AppliedLayout,
  flowing?: ReadonlyMap<string, number | null>,
  /** Transactions appended after `tr`: `flowing` is as they left the document. */
  later: readonly Transaction[] = [],
  /** The drawings `applied` goes with: the covers wait for them if not yet shown. */
  underlay: Underlay | null = null,
): void {
  const layer = layerOf(view);
  if (!layer) return;
  const covers = movedMarkers(tr, applied, flowing && flowingBefore(flowing, later));
  if (covers.length > 0) layer.cover(covers, underlay);
}

/**
 * `flowing`'s positions mapped back through the appended transactions to
 * the document the root transaction made (PR 3027 review 15, finding 3).
 */
export function flowingBefore(
  flowing: ReadonlyMap<string, number | null>,
  later: readonly Transaction[],
): ReadonlyMap<string, number | null> {
  const changed = later.filter((t) => t.docChanged);
  if (changed.length === 0) return flowing;
  const out = new Map<string, number | null>();
  for (const [prefix, pos] of flowing) {
    let at = pos;
    for (let i = changed.length - 1; at !== null && i >= 0; i--) {
      const r = changed[i].mapping.invert().mapResult(at);
      at = r.deleted ? null : r.pos;
    }
    out.set(prefix, at);
  }
  return out;
}
