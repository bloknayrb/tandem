/**
 * The page-editing plugin's state (ADR-063; PR 4.2, split out in 4.5): the
 * applied layout, each once-paired block's start mapped through every edit,
 * and the decorations, carried through each transaction by `applyTr`.
 */

import type { Node as PmNode } from "@tiptap/pm/model";
import { PluginKey, type Transaction } from "@tiptap/pm/state";
import { Mapping } from "@tiptap/pm/transform";
import { type Decoration, DecorationSet } from "@tiptap/pm/view";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import { assignIds, type BlockIds, idsOf, ordinalOf } from "./block-ids.js";
import { type BlockRemap, remapBlocks, syncStepMap } from "./block-remap.js";
import { blockKeys, ChangeLog, changedStarts, touchedRanges } from "./changed-blocks.js";
import { type DecorationSpec, PE_BREAK } from "./decoration-specs.js";
import {
  across,
  columnTail,
  disturbersAcross,
  leafAfter,
  type Middle,
  middlePages,
  middleStarts,
  pairedAcross,
  samePairing,
} from "./fast-path.js";
import {
  type AppliedLayout,
  disturbersOf,
  layoutSpecs,
  mapRuns,
  modelRuns,
  type PairedBlock,
  pairedBlocks,
  pairedStarts,
  type RunSpec,
  seedPaired,
  toDecorationSet,
  toDecorations,
  unsupportedStarts,
} from "./layout-decorations.js";
import { docLeaves, leafAt } from "./leaves.js";
import type { Spacers } from "./spacers.js";
import type { Underlay } from "./underlay.js";
import type { Disturber } from "./vertical.js";

export interface PageEditApply {
  applied: AppliedLayout;
  /** By answer ordinal: each run's face's generated family. */
  families: ReadonlyMap<number, readonly string[]>;
  /** The page drawings under the text, loaded as pages come near; null only in tests (no pass runs). */
  underlay: Underlay | null;
  /** By the editor's top-level block index at dispatch, the pages it lies on; null if unknown. */
  blockPages: ReadonlyMap<number, readonly number[]> | null;
  /**
   * By leaf index at dispatch (`docLeaves`), its laid-out path key, the one the
   * click maps name it by (`leafLayoutKeys`); null if unknown.
   */
  leafPaths: readonly (string | null)[] | null;
}

/** `rebuild`: decorations mapped through a composition are built again once it ends. */
export type PageEditMeta = { apply: PageEditApply } | { clear: true } | { rebuild: true };

export interface PageEditState {
  layout: PageEditApply | null;
  flowing: Map<string, number | null>;
  /** The starts of the blocks unsupported at apply time, mapped through every edit. */
  collapsed: (number | null)[];
  /** Per collapsed block, the pages it lies on (null: unknown, so it counts as on every one). */
  collapsedPages: (readonly number[] | null)[];
  /**
   * Per collapsed block, its laid-out path key (the hits' paths name it so);
   * null when unknown. Fixed at dispatch: it names the layout's block,
   * whatever edits move it in the editor.
   */
  collapsedIds: (string | null)[];
  /** The mapped run spans of each block that stopped pairing (see `nextRuns`). */
  runs: Map<string, RunSpec[]>;
  decos: DecorationSet;
  /** The decorations were mapped through a composition, not built from the layout. */
  mapped: boolean;
  /** The pages each state's edit changed, by `gen`, for the view's pass. */
  log: ChangeLog;
  /** This state's generation in `log`. */
  gen: number;
  /**
   * Set on a newly applied layout whose decorations were the old layout's
   * with only some blocks built again (`relaidDecos`): the layout it was
   * diffed against and the pages of every block built again, old and new.
   * The view reads only those pages again when `from` is what it measured.
   */
  relaid?: { from: AppliedLayout; pages: ReadonlySet<number> };
}

export const EMPTY: PageEditState = {
  layout: null,
  flowing: new Map(),
  runs: new Map(),
  collapsed: [],
  collapsedPages: [],
  collapsedIds: [],
  decos: DecorationSet.empty,
  mapped: false,
  log: new ChangeLog(),
  gen: 0,
};

export const pmdPageEditKey = new PluginKey<PageEditState>("pmdPageEdit");

function startsOf(doc: PmNode, layout: PageEditApply): Map<string, number | null> {
  return new Map(pairedBlocks(doc, layout.applied).map((b) => [b.prefix, b.pos]));
}

function build(
  doc: PmNode,
  layout: PageEditApply,
  flowing: ReadonlyMap<string, number | null>,
  collapsed: readonly (number | null)[],
  runs: ReadonlyMap<string, readonly RunSpec[]>,
  spacers: Spacers,
  paired: readonly PairedBlock[] = pairedBlocks(doc, layout.applied),
) {
  return toDecorationSet(
    doc,
    layoutSpecs(doc, layout.applied, flowing, collapsed, runs, paired),
    spacers,
  );
}

function mapPos(tr: Transaction, pos: number | null): number | null {
  if (pos === null) return null;
  const r = tr.mapping.mapResult(pos, 1);
  return r.deleted ? null : r.pos;
}

/**
 * A flowing block's start, found by its content: its first character mapped,
 * then that character's block. Enter at the block's start puts a new empty
 * block before it, which its mapped start would land on.
 */
function mapBlock(tr: Transaction, pos: number | null): number | null {
  if (pos === null) return null;
  const node = topAt(tr.before, pos);
  if (node && node.content.size > 0) {
    const r = tr.mapping.mapResult(pos + 1, 1);
    if (!r.deleted) {
      const start = topStartOf(tr.doc, r.pos);
      if (start !== null) return start;
    }
  }
  return mapPos(tr, pos);
}

/**
 * The leaves of `doc` (`leaves.ts`: the top-level blocks until lists and
 * quotes are placed) and their starts, worked out once per document:
 * `doc.nodeAt` and `doc.resolve` scan the children from the first, which for
 * each of a hundred flowing blocks at thousands of blocks costs milliseconds
 * a keystroke.
 */
const topsMemo = new WeakMap<PmNode, { starts: number[]; nodes: PmNode[] }>();
function tops(doc: PmNode): { starts: number[]; nodes: PmNode[] } {
  let t = topsMemo.get(doc);
  if (!t) {
    const leaves = docLeaves(doc);
    t = { starts: leaves.map((l) => l.pos), nodes: leaves.map((l) => l.node) };
    topsMemo.set(doc, t);
  }
  return t;
}

/** The index of the last leaf starting at or before `pos`, or -1. */
function topIndex(doc: PmNode, pos: number): number {
  const { starts } = tops(doc);
  let lo = 0;
  let hi = starts.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] <= pos) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

/** The leaf starting exactly at `pos`, or null. */
function topAt(doc: PmNode, pos: number): PmNode | null {
  const i = topIndex(doc, pos);
  return i >= 0 && tops(doc).starts[i] === pos ? tops(doc).nodes[i] : null;
}

/** The start of the leaf holding `pos` strictly inside it, or null (`leafAt`). */
function topStartOf(doc: PmNode, pos: number): number | null {
  const i = topIndex(doc, pos);
  if (i < 0) return null;
  const { starts, nodes } = tops(doc);
  return pos > starts[i] && pos < starts[i] + nodes[i].nodeSize ? starts[i] : null;
}

/**
 * The run spans of each block that was paired at apply time and no longer
 * is, carried through `tr`: taken from the model where the block last paired
 * (its text then matched the model), then mapped through every edit, so a
 * bold run stays on the bold letters while the block is typed in.
 */
function nextRuns(
  tr: Transaction,
  old: PageEditState,
  layout: PageEditApply,
  flowing: ReadonlyMap<string, number | null>,
  placed: ReadonlySet<string>,
  /** A y-sync change's block matching (`remapBlocks`); null for a plain one. */
  synced: BlockRemap | null,
): Map<string, RunSpec[]> {
  const out = new Map<string, RunSpec[]>();
  for (const [prefix, pos] of flowing) {
    const was = old.flowing.get(prefix) ?? null;
    if (pos === null || was === null || placed.has(prefix)) continue;
    let prev: readonly RunSpec[] | undefined = old.runs.get(prefix);
    if (!prev) {
      const ordinal = ordinalOf(layout.applied, prefix);
      const model = ordinal === null ? undefined : layout.applied.models.get(ordinal);
      const node = tr.before.nodeAt(was);
      if (!model || !node) continue;
      prev = modelRuns(model, prefix, was);
    }
    out.set(prefix, mapRuns(prev, runMover(tr, synced, was, pos)));
  }
  return out;
}

/**
 * How a flowing block's run positions move through `tr`. A y-sync replace
 * maps every position deleted: a block matched by content moved whole, and
 * one placed by the change's own range (undo of Enter joins two) maps
 * through that range, so the runs after the join come back by what was
 * taken out (Windows fault 1, plan rev 3 R2).
 */
function runMover(
  tr: Transaction,
  synced: BlockRemap | null,
  was: number,
  pos: number,
): (p: number, assoc: number) => number {
  if (!synced) return (p, assoc) => tr.mapping.map(p, assoc);
  const step = synced.byDiff.has(was) ? synced.step : null;
  return step ? (p, assoc) => step.map(p, assoc) : (p) => p + pos - was;
}

export function applyTr(
  tr: Transaction,
  old: PageEditState,
  composing: boolean,
  spacers: Spacers,
  /** Test only: false keeps every transaction on the full path. */
  fast = true,
): PageEditState {
  const meta = tr.getMeta(pmdPageEditKey) as PageEditMeta | undefined;
  const byMeta = metaState(tr, meta, old, spacers);
  if (byMeta) return byMeta;
  if (!old.layout || !tr.docChanged) return old;
  // A y-sync transaction replaces the whole document in one step: its blocks
  // are matched by content instead, and a block that pairs is found by its
  // digest first (a content match can guess wrong between changed blocks).
  const synced = tr.getMeta(ySyncPluginKey) !== undefined;
  // Mid-composition the DOM is the input method's: rebuilding decorations
  // there would redraw the text being composed. Any transaction then (a
  // remote one carries no composition meta) maps instead.
  const mapped = composing || !!tr.getMeta("composition");
  const middle =
    fast && !synced && !mapped && !meta && !old.mapped ? samePairing(tr, old.layout.applied) : null;
  if (middle) return carried(tr, old, old.layout, middle, spacers);
  const { move, moveBlock, remap } = movers(tr, synced);
  const paired = pairedBlocks(tr.doc, old.layout.applied);
  // A block that pairs is where it pairs now (Enter at its start moves it
  // past the new empty block, which a mapped start would stay on).
  const again = new Map(paired.map((b) => [b.prefix, b.pos]));
  const flowing = new Map(
    [...old.flowing].map(([p, pos]) => [p, again.get(p) ?? moveBlock(pos) ?? null]),
  );
  const collapsed = old.collapsed.map(move);
  const runs = nextRuns(tr, old, old.layout, flowing, placedOf(paired), remap);
  // A y-sync replace maps every decoration deleted: it is mapped as the
  // change of the blocks between the unchanged ones at each end instead.
  const through = synced ? new Mapping([syncStepMap(tr.before, tr.doc)]) : tr.mapping;
  const parts = { flowing, collapsed, runs, paired };
  const { decos, pages } = nextDecos(
    tr,
    old,
    mapped,
    through,
    synced ? null : tr.steps,
    parts,
    spacers,
  );
  return {
    layout: old.layout,
    flowing,
    collapsed,
    collapsedPages: old.collapsedPages,
    collapsedIds: old.collapsedIds,
    runs,
    decos,
    mapped,
    log: old.log,
    gen: logged(old, pages),
    ...carryRelaid(old, pages),
  };
}

/**
 * A re-layout's diff carried across an edit before its first pass, with the
 * edit's pages added; dropped (every page read) when the edit changed all.
 */
function carryRelaid(
  old: PageEditState,
  pages: ReadonlySet<number> | null,
): Pick<PageEditState, "relaid"> {
  const r = old.relaid;
  return r && pages ? { relaid: { from: r.from, pages: new Set([...r.pages, ...pages]) } } : {};
}

/** The state a layout meta (or no layout, or no edit) makes, or undefined for an edit's own. */
function metaState(
  tr: Transaction,
  meta: PageEditMeta | undefined,
  old: PageEditState,
  spacers: Spacers,
): PageEditState | undefined {
  if (meta && "clear" in meta) return EMPTY;
  // The old decorations and starts are in `tr.before`'s coordinates: reused
  // only by a meta on a transaction that changed no text (all today).
  if (meta && "apply" in meta) {
    const from = tr.docChanged ? EMPTY : old;
    return applied(tr.doc, withIds(tr.doc, meta.apply, from), spacers, from);
  }
  if (old.layout && meta && "rebuild" in meta && old.mapped)
    return {
      ...old,
      // Every page is logged: a diff kept would read too few.
      relaid: undefined,
      decos: build(tr.doc, old.layout, old.flowing, old.collapsed, old.runs, spacers),
      mapped: false,
      gen: logged(old, null),
    };
  return undefined;
}

/** The prefixes of `paired`, once per list. */
const placedMemo = new WeakMap<readonly PairedBlock[], ReadonlySet<string>>();
function placedOf(paired: readonly PairedBlock[]): ReadonlySet<string> {
  let out = placedMemo.get(paired);
  if (!out) placedMemo.set(paired, (out = new Set(paired.map((b) => b.prefix))));
  return out;
}

/** Whether a block of `paired` (in document order) starts at `pos`. */
function pairedAt(paired: readonly PairedBlock[], pos: number): boolean {
  let lo = 0;
  let hi = paired.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const at = paired[mid].pos;
    if (at === pos) return true;
    if (at < pos) lo = mid + 1;
    else hi = mid - 1;
  }
  return false;
}

/** The state after `tr` on the fast path (`fast-path.ts`): the pairing carried across `m`. */
function carried(
  tr: Transaction,
  old: PageEditState,
  layout: PageEditApply,
  m: Middle,
  spacers: Spacers,
): PageEditState {
  const { move, moveBlock } = movers(tr, false);
  const before = pairedBlocks(tr.before, layout.applied);
  const paired = pairedAcross(m, before);
  seedPaired(tr.doc, layout.applied, paired);
  const newTo = m.oldTo + m.delta;
  // One walk carries the flowing starts and notes whether one is in the middle.
  let flowed = false;
  const flowingAt = new Set<number>();
  const flowing = new Map<string, number | null>();
  for (const [p, pos] of old.flowing) {
    const next = across(m, pos, moveBlock);
    flowing.set(p, next);
    if (pos !== null && pos >= m.from && pos < m.oldTo) flowed = true;
    if (next === null) continue;
    if (next >= m.from && next < newTo) flowed = true;
    flowingAt.add(next);
  }
  const collapsed = old.collapsed.map((pos) => across(m, pos, move));
  const placed = placedOf(before);
  if (paired !== before) placedMemo.set(paired, placed);
  const runs = nextRuns(tr, old, layout, flowing, placed, null);
  const starts = middleStarts(m, tr.doc);
  // A paired one never reads it (review 23, finding 3).
  const after = leafAfter(m, tr.doc);
  if (after !== undefined && !pairedAt(paired, after)) starts.add(after);
  if (flowed) {
    // The free blocks after the middle whose column it may give (`columnTail`).
    const drawn = (pos: number) =>
      pairedAt(paired, pos) || (flowingAt.has(pos) && !collapsed.includes(pos));
    for (const pos of columnTail(m, tr.doc, drawn)) starts.add(pos);
  }
  const set = old.decos.map(tr.mapping, tr.doc);
  const specs = layoutSpecs(tr.doc, layout.applied, flowing, collapsed, runs, paired, starts);
  const next: PageEditState = {
    layout,
    flowing,
    collapsed,
    collapsedPages: old.collapsedPages,
    collapsedIds: old.collapsedIds,
    runs,
    decos: replaceBlocks(set, tr.doc, starts, specs, spacers),
    mapped: false,
    log: old.log,
    gen: logged(old, middlePages(m, paired)),
    ...carryRelaid(old, middlePages(m, paired)),
  };
  const was = disturbersMemo.get(old);
  if (was) disturbersMemo.set(next, disturbersAcross(m, tr.doc, was, paired, new Set(collapsed)));
  return next;
}

const disturbersMemo = new WeakMap<PageEditState, readonly Disturber[]>();
/**
 * The blocks in browser flow under `st` (whose document is `doc`), once per
 * state: carried across the edit on the fast path, else `disturbersOf`.
 */
export function disturbersFor(st: PageEditState, doc: PmNode): readonly Disturber[] {
  let out = disturbersMemo.get(st);
  if (!out && st.layout) {
    out = disturbersOf(doc, pairedBlocks(doc, st.layout.applied), st.collapsed);
    disturbersMemo.set(st, out);
  }
  return out ?? [];
}

/** The decorations after `tr`, and the pages it changed (null: all). */
function nextDecos(
  tr: Transaction,
  old: PageEditState,
  mapped: boolean,
  through: Mapping,
  steps: Transaction["steps"] | null,
  parts: Parameters<typeof incremental>[4],
  spacers: Spacers,
): { decos: DecorationSet; pages: ReadonlySet<number> | null } {
  if (mapped) {
    // Every changed block but the one being composed is built again: an
    // unmarked block is drawn collapsed, so a block a remote edit made or
    // unmarked cannot wait for the composition to end. The composed block is
    // built too when it lost its own marks (`stillMarked`).
    const head = tr.doc.resolve(tr.selection.head);
    const own = leafAt(head)?.pos;
    return { decos: incremental(tr, old, through, steps, parts, spacers, own).decos, pages: null };
  }
  if (old.mapped) {
    const { flowing, collapsed, runs, paired } = parts;
    const layout = old.layout as PageEditApply;
    return { decos: build(tr.doc, layout, flowing, collapsed, runs, spacers, paired), pages: null };
  }
  return incremental(tr, old, through, steps, parts, spacers);
}

/** The next generation after `old`'s, with the pages its edit changed logged (null: all). */
function logged(old: PageEditState, pages: ReadonlySet<number> | null): number {
  const gen = old.gen + 1;
  old.log.add(gen, pages);
  return gen;
}

/**
 * `set` with every decoration of each block starting at `changed` replaced
 * by `specs`. Only the difference is written: steady typing in a block
 * rebuilds decorations equal to the ones already mapped there, and
 * `DecorationSet.remove` scans every block's child set for each decoration
 * it removes, which at thousands of blocks costs more than the rest of the
 * keystroke.
 */
function replaceBlocks(
  set: DecorationSet,
  doc: PmNode,
  changed: ReadonlySet<number>,
  specs: readonly DecorationSpec[],
  spacers: Spacers,
): DecorationSet {
  const old: Decoration[] = [];
  for (const pos of changed) {
    const node = doc.nodeAt(pos);
    // Inside the block (its own node decoration too), nothing of a neighbour's.
    if (node) old.push(...set.find(pos + 1, pos + node.nodeSize - 1));
  }
  const next = toDecorations(specs, spacers);
  const id = (d: Decoration) => `${d.from}|${d.to}|${d.spec.pe}`;
  // By id, the old copies not yet matched (a multimap: one id may repeat).
  const spare = new Map<string, Decoration[]>();
  for (const o of old) {
    const k = id(o);
    const list = spare.get(k);
    if (list) list.push(o);
    else spare.set(k, [o]);
  }
  const added = next.filter((d) => !spare.get(id(d))?.pop());
  const unmatched = [...spare.values()].flat();
  // `remove` drops every decoration equal to one it is given: when a spare
  // copy of a kept one goes (two flowing pairings on one block), all go and
  // the kept ones are added back.
  const ids = new Set(unmatched.map(id));
  // `remove` writes nulls into the array it is given: a fresh one here.
  const kept = unmatched.length ? set.remove(unmatched) : set;
  const fresh = new Set(added);
  const back = ids.size ? next.filter((d) => ids.has(id(d)) && !fresh.has(d)) : [];
  added.push(...back);
  return added.length ? kept.add(doc, added) : kept;
}

/**
 * The layout as applied: a new layout object carrying its prefixes, drawn
 * from the old state's table (plan pr47 R2, I1 of round 2: never the
 * dispatched object, whose pairing is memoized already).
 */
function withIds(doc: PmNode, layout: PageEditApply, old: PageEditState): PageEditApply {
  const prev = old.layout?.applied;
  // One meta applied to two states from the same layout (a reference state
  // in a test, a re-applied transaction) gets the same ids, in its own
  // layout object (each state's pairing is memoized on its own). Keyed by
  // the answer's block list, which a copy of the layout shares, and the old
  // ids, not the document: two states that differ there can get the same ids
  // where they would place blocks apart. Harmless, as a prefix carries no
  // length by itself (reuse needs the same x key, and the pass keeps a length
  // only for the same element), and a cleared mode forgets every length.
  let byOld = idsMemo.get(layout.applied.blocks);
  if (!byOld) idsMemo.set(layout.applied.blocks, (byOld = new WeakMap()));
  const memoKey = prev ? idsOf(prev) : NO_IDS;
  let ids = byOld.get(memoKey);
  if (!ids) {
    // Where each of the old layout's blocks is now: its start mapped through
    // every edit since (`flowing`), so copies of an edited paragraph, which
    // the old answer no longer pairs, still find their own prefixes.
    const was = prev ? { ids: idsOf(prev), starts: oldStarts(prev, old.flowing) } : null;
    ids = assignIds(layout.applied, layout.families, pairedStarts(doc, layout.applied), was);
    byOld.set(memoKey, ids);
  }
  return { ...layout, applied: { ...layout.applied, ids } };
}
const idsMemo = new WeakMap<object, WeakMap<object, BlockIds>>();

/** The old layout's blocks' starts now, by ordinal. */
function oldStarts(
  prev: AppliedLayout,
  flowing: ReadonlyMap<string, number | null>,
): Map<number, number> {
  const out = new Map<number, number>();
  for (const [prefix, pos] of flowing) {
    const ordinal = ordinalOf(prev, prefix);
    if (pos !== null && ordinal !== null) out.set(ordinal, pos);
  }
  return out;
}
const NO_IDS = {};

/**
 * The state a newly applied layout starts. Its decorations are the old
 * layout's set with only the blocks whose pairing differs built again (plan
 * pr47 §4): a block keeps its prefix across layouts (`block-ids.ts`), and its
 * specs are a function of its model and prefix, so an equal key (paired under
 * the same prefix, flowing, collapsed or neither) means equal decorations.
 * Built in full for the first layout, or after mapped decorations.
 */
function applied(
  doc: PmNode,
  layout: PageEditApply,
  spacers: Spacers,
  old: PageEditState = EMPTY,
): PageEditState {
  const flowing = startsOf(doc, layout);
  const collapsed = unsupportedStarts(doc, layout.applied);
  const located = layout.blockPages;
  const leaves = docLeaves(doc);
  const at = collapsed.map((start) => topIndex(doc, start));
  // A leaf in a list or quote lies on its top-level block's pages, or fewer.
  const collapsedPages = at.map((i) => (i < 0 ? null : (located?.get(leaves[i].top) ?? null)));
  const collapsedIds = at.map((i) => (i < 0 ? null : (layout.leafPaths?.[i] ?? null)));
  const runs = new Map<string, RunSpec[]>();
  const paired = pairedBlocks(doc, layout.applied);
  const re =
    old.layout && !old.mapped
      ? relaidDecos(doc, old, { flowing, collapsed, runs, paired }, layout, spacers)
      : null;
  return {
    layout,
    flowing,
    collapsed,
    collapsedPages,
    collapsedIds,
    runs,
    decos: re ? re.decos : build(doc, layout, flowing, collapsed, runs, spacers, paired),
    mapped: false,
    // A new layout's log: the view measures every page of it first, or
    // only `relaid.pages` (`plugin.ts`).
    log: new ChangeLog(),
    gen: 0,
    ...(re && old.layout ? { relaid: { from: old.layout.applied, pages: re.pages } } : {}),
  };
}

const keysMemo = new WeakMap<
  object,
  {
    doc: PmNode;
    paired: readonly PairedBlock[];
    collapsed: readonly (number | null)[];
    applied: AppliedLayout;
    keys: ReturnType<typeof blockKeys>;
  }
>();
/**
 * `blockKeys`, once per state: the keys a transaction builds for its new
 * state are the old keys of the next one, found again by the same flowing
 * map, pairing, collapsed list and document.
 */
function keysOf(
  doc: PmNode,
  paired: readonly PairedBlock[],
  flowing: ReadonlyMap<string, number | null>,
  collapsed: (number | null)[],
  applied: AppliedLayout,
): ReturnType<typeof blockKeys> {
  const hit = keysMemo.get(flowing);
  if (
    hit &&
    hit.doc === doc &&
    hit.paired === paired &&
    hit.collapsed === collapsed &&
    hit.applied === applied
  )
    return hit.keys;
  const keys = blockKeys(doc, paired, flowing, collapsed, applied);
  keysMemo.set(flowing, { doc, paired, collapsed, applied, keys });
  return keys;
}

/** The old layout's decorations with the blocks whose pairing key changed built again. */
function relaidDecos(
  doc: PmNode,
  old: PageEditState,
  next: Parameters<typeof incremental>[4],
  layout: PageEditApply,
  spacers: Spacers,
): { decos: DecorationSet; pages: Set<number> } {
  const was = old.layout as PageEditApply;
  const oldKeys = keysOf(
    doc,
    pairedBlocks(doc, was.applied),
    old.flowing,
    old.collapsed,
    was.applied,
  );
  const newKeys = keysOf(doc, next.paired, next.flowing, next.collapsed, layout.applied);
  const changed = new Set<number>();
  const pages = new Set<number>();
  for (const [pos, k] of newKeys) {
    const o = oldKeys.get(pos);
    if (o?.key === k.key) continue;
    changed.add(pos);
    for (const p of [...k.pages, ...(o?.pages ?? [])]) pages.add(p);
  }
  if (changed.size === 0) return { decos: old.decos, pages };
  const specs = layoutSpecs(
    doc,
    layout.applied,
    next.flowing,
    next.collapsed,
    next.runs,
    next.paired,
    changed,
  );
  return { decos: replaceBlocks(old.decos, doc, changed, specs, spacers), pages };
}

/**
 * The old set mapped, with only the blocks the edit can have changed built
 * again (`changedStarts`), less `composed` (the block an input method owns
 * mid-composition); `old` has a layout.
 */
function incremental(
  tr: Transaction,
  old: PageEditState,
  through: Mapping,
  steps: Transaction["steps"] | null,
  next: {
    flowing: ReadonlyMap<string, number | null>;
    collapsed: (number | null)[];
    runs: ReadonlyMap<string, readonly RunSpec[]>;
    paired: readonly PairedBlock[];
  },
  spacers: Spacers,
  composed?: number,
): { decos: DecorationSet; pages: ReadonlySet<number> } {
  const layout = old.layout as PageEditApply;
  // The old keys are the old state's: its document, pairing and kept starts.
  const oldKeys = keysOf(
    tr.before,
    pairedBlocks(tr.before, layout.applied),
    old.flowing,
    old.collapsed,
    layout.applied,
  );
  const newKeys = keysOf(tr.doc, next.paired, next.flowing, next.collapsed, layout.applied);
  const changed = changedStarts(tr.doc, through, touchedRanges(through, steps), oldKeys, newKeys);
  const set = old.decos.map(through, tr.doc);
  if (composed !== undefined && stillMarked(set, tr.doc, composed)) changed.starts.delete(composed);
  const { flowing, collapsed, runs, paired } = next;
  const specs = layoutSpecs(
    tr.doc,
    layout.applied,
    flowing,
    collapsed,
    runs,
    paired,
    changed.starts,
  );
  return {
    decos: replaceBlocks(set, tr.doc, changed.starts, specs, spacers),
    pages: changed.pages,
  };
}

/**
 * Whether the block at `pos` kept a mark through the mapping: its own node
 * decoration (flowing, free) or a spacer (paired). An unmarked block is drawn
 * collapsed, so a block being composed that lost its marks (a cross-block
 * replace, a remote edit over it, both of which redrew its text already) is
 * built again rather than hidden until the composition ends.
 */
function stillMarked(set: DecorationSet, doc: PmNode, pos: number): boolean {
  const node = doc.nodeAt(pos);
  if (!node) return true;
  const end = pos + node.nodeSize;
  return set
    .find(pos + 1, end - 1)
    .some((d) => (d.from === pos && d.to === end && isNodeMark(d)) || isSpacer(d));
}

function isNodeMark(d: Decoration): boolean {
  return String(d.spec.pe ?? "").startsWith("n|");
}

function isSpacer(d: Decoration): boolean {
  const pe = String(d.spec.pe ?? "");
  return pe.startsWith("w|") && pe.split("|")[4]?.split(" ").includes(PE_BREAK) === true;
}

/** How a block start (and any other kept start) moves through `tr`. */
function movers(tr: Transaction, synced: boolean) {
  const remap = synced ? remapBlocks(tr.before, tr.doc) : null;
  if (remap) {
    const move = (pos: number | null) => (pos === null ? null : remap.map(pos));
    return { move, moveBlock: move, remap };
  }
  return {
    move: (pos: number | null) => mapPos(tr, pos),
    moveBlock: (pos: number | null) => mapBlock(tr, pos),
    remap: null,
  };
}
