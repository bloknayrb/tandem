/**
 * Option C of the lists-and-quotes plan (the coordinator's pick, 01-01, not
 * Bryan's): while a new item is typed, the items below it move down in the
 * browser's flow, but the page's drawing still shows their bullets and
 * numbers where they were. Until the next layout's drawings arrive, those
 * markers are papered over rather than left beside the wrong item.
 *
 * Which markers: every paired leaf's after the edit's first change, before
 * the edit or after it (an item the edit moved, as by Tab, is paired no
 * longer), on the first page among them (a later page's lines are placed from its own
 * top, so they do not move). Later lists move too, not only the edited one.
 * The server gives each leaf its marker's box (`RunBlock.markers`, thousandths
 * of a point on the page); a box of another shape is skipped. A task item's
 * checkbox is drawn as rects; the server gives their union as its box.
 */
import type { Transaction } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import type { RunBlock } from "../../utils/pmd-runs.js";
import { syncStepMap } from "./block-remap.js";
import { touchedRanges } from "./changed-blocks.js";
import { type AppliedLayout, pairedBlocks } from "./layout-decorations.js";
import { layerOf, type PageCover } from "./underlay.js";

/** Thousandths of a point to CSS px. */
const PX = 96 / 72 / 1000;
/** CSS px a cover reaches past its marker's box on each side. */
export const COVER_PAD = 1;

/** The covers for the markers `tr` moved away from their items, in CSS px per page. */
export function movedMarkers(tr: Transaction, applied: AppliedLayout): PageCover[] {
  const first = firstChange(tr);
  if (first === null) return [];
  const [fromBefore, from] = first;
  // The leaves after the change as they stand now, and as they stood: an item
  // the edit itself moved (Tab) is no longer paired, and its marker moved too.
  const moved = new Map<number, number>();
  for (const b of pairedBlocks(tr.before, applied))
    if (b.pos >= fromBefore) moved.set(b.ordinal, b.model.lines[0]?.page ?? Infinity);
  for (const b of pairedBlocks(tr.doc, applied))
    if (b.pos >= from) moved.set(b.ordinal, b.model.lines[0]?.page ?? Infinity);
  if (moved.size === 0) return [];
  const page = Math.min(...moved.values());
  const byOrdinal = new Map(applied.blocks.map((b) => [b.ordinal, b]));
  const out: PageCover[] = [];
  for (const ordinal of moved.keys())
    for (const box of markersOf(byOrdinal.get(ordinal))) if (box.page === page) out.push(box);
  return out;
}

/**
 * Where `tr` first changes the document, before it and after it. A y-sync
 * transaction's one step spans the whole document, so its change is read
 * from the leaves it left alike (`syncStepMap`) instead.
 */
function firstChange(tr: Transaction): [number, number] | null {
  if (tr.getMeta(ySyncPluginKey) !== undefined) {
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
export function coverMovedMarkers(view: EditorView, tr: Transaction, applied: AppliedLayout): void {
  const layer = layerOf(view);
  if (!layer) return;
  const covers = movedMarkers(tr, applied);
  if (covers.length > 0) layer.cover(covers);
}
