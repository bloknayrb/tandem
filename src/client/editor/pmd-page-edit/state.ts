/**
 * The page-editing plugin's state (ADR-063; PR 4.2, split out in 4.5): the
 * applied layout, each once-paired block's start mapped through every edit,
 * and the decorations, carried through each transaction by `applyTr`.
 */

import type { Node as PmNode } from "@tiptap/pm/model";
import { PluginKey, type Transaction } from "@tiptap/pm/state";
import { Mapping } from "@tiptap/pm/transform";
import { DecorationSet } from "@tiptap/pm/view";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import { blockRemap, syncStepMap } from "./block-remap.js";
import {
  type AppliedLayout,
  layoutSpecs,
  mapRuns,
  modelRuns,
  pairedBlocks,
  type RunSpec,
  toDecorationSet,
  unsupportedStarts,
} from "./layout-decorations.js";
import type { Spacers } from "./spacers.js";
import type { Underlay } from "./underlay.js";

export interface PageEditApply {
  applied: AppliedLayout;
  /** By answer ordinal: each run's face's generated family. */
  families: ReadonlyMap<number, readonly string[]>;
  /** The page drawings under the text, loaded as pages come near; null only in tests (no pass runs). */
  underlay: Underlay | null;
  /** By the editor's top-level block index at dispatch, the pages it lies on; null if unknown. */
  blockPages: ReadonlyMap<number, readonly number[]> | null;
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
  /** The mapped run spans of each block that stopped pairing (see `nextRuns`). */
  runs: Map<string, RunSpec[]>;
  decos: DecorationSet;
  /** The decorations were mapped through a composition, not built from the layout. */
  mapped: boolean;
}

export const EMPTY: PageEditState = {
  layout: null,
  flowing: new Map(),
  runs: new Map(),
  collapsed: [],
  collapsedPages: [],
  decos: DecorationSet.empty,
  mapped: false,
};

export const pmdPageEditKey = new PluginKey<PageEditState>("pmdPageEdit");

function startsOf(doc: PmNode, layout: PageEditApply): Map<string, number | null> {
  return new Map(pairedBlocks(doc, layout.applied).map((b) => [b.prefix, b.pos]));
}

function build(
  doc: PmNode,
  layout: PageEditApply,
  flowing: ReadonlyMap<string, number | null>,
  collapsed: (number | null)[],
  runs: ReadonlyMap<string, readonly RunSpec[]>,
  spacers: Spacers,
  paired = pairedBlocks(doc, layout.applied),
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
  const node = tr.before.nodeAt(pos);
  if (node && node.content.size > 0) {
    const r = tr.mapping.mapResult(pos + 1, 1);
    if (!r.deleted) {
      const $c = tr.doc.resolve(r.pos);
      if ($c.depth >= 1) return $c.before(1);
    }
  }
  return mapPos(tr, pos);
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
  synced: boolean,
): Map<string, RunSpec[]> {
  const out = new Map<string, RunSpec[]>();
  for (const [prefix, pos] of flowing) {
    const was = old.flowing.get(prefix) ?? null;
    if (pos === null || was === null || placed.has(prefix)) continue;
    let prev: readonly RunSpec[] | undefined = old.runs.get(prefix);
    if (!prev) {
      const model = layout.applied.models.get(Number(prefix.slice(2)));
      const node = tr.before.nodeAt(was);
      if (!model || !node) continue;
      prev = modelRuns(model, prefix, was, node.nodeSize);
    }
    // A y-sync replace maps every position deleted: the block moved whole.
    out.set(
      prefix,
      synced
        ? mapRuns(prev, (p) => p + pos - was)
        : mapRuns(prev, (p, assoc) => tr.mapping.map(p, assoc)),
    );
  }
  return out;
}

export function applyTr(
  tr: Transaction,
  old: PageEditState,
  composing: boolean,
  spacers: Spacers,
): PageEditState {
  const meta = tr.getMeta(pmdPageEditKey) as PageEditMeta | undefined;
  if (meta && "clear" in meta) return EMPTY;
  if (meta && "apply" in meta) {
    const flowing = startsOf(tr.doc, meta.apply);
    const collapsed = unsupportedStarts(tr.doc, meta.apply.applied);
    const located = meta.apply.blockPages;
    const collapsedPages = collapsed.map((at) => located?.get(tr.doc.resolve(at).index(0)) ?? null);
    const runs = new Map<string, RunSpec[]>();
    return {
      layout: meta.apply,
      flowing,
      collapsed,
      collapsedPages,
      runs,
      decos: build(tr.doc, meta.apply, flowing, collapsed, runs, spacers),
      mapped: false,
    };
  }
  if (!old.layout) return old;
  if (meta && "rebuild" in meta && old.mapped)
    return {
      ...old,
      decos: build(tr.doc, old.layout, old.flowing, old.collapsed, old.runs, spacers),
      mapped: false,
    };
  if (!tr.docChanged) return old;
  // A y-sync transaction replaces the whole document in one step: its blocks
  // are matched by content instead, and a block that pairs is found by its
  // digest first (a content match can guess wrong between changed blocks).
  const synced = tr.getMeta(ySyncPluginKey) !== undefined;
  const remap = synced ? blockRemap(tr.before, tr.doc) : null;
  const move = (pos: number | null) =>
    remap ? (pos === null ? null : remap(pos)) : mapPos(tr, pos);
  const moveBlock = (pos: number | null) =>
    remap ? (pos === null ? null : remap(pos)) : mapBlock(tr, pos);
  const paired = pairedBlocks(tr.doc, old.layout.applied);
  // A block that pairs is where it pairs now (Enter at its start moves it
  // past the new empty block, which a mapped start would stay on).
  const again = new Map(paired.map((b) => [b.prefix, b.pos]));
  const flowing = new Map(
    [...old.flowing].map(([p, pos]) => [p, again.get(p) ?? moveBlock(pos) ?? null]),
  );
  const collapsed = old.collapsed.map(move);
  const placed = new Set(paired.map((b) => b.prefix));
  const runs = nextRuns(tr, old, old.layout, flowing, placed, synced);
  // Mid-composition the DOM is the input method's: rebuilding decorations
  // there would redraw the text being composed. Any transaction then (a
  // remote one carries no composition meta) maps instead.
  const mapped = composing || !!tr.getMeta("composition");
  // A y-sync replace maps every decoration deleted: it is mapped as the
  // change of the blocks between the unchanged ones at each end instead.
  const through = synced ? new Mapping([syncStepMap(tr.before, tr.doc)]) : tr.mapping;
  const decos = mapped
    ? old.decos.map(through, tr.doc)
    : build(tr.doc, old.layout, flowing, collapsed, runs, spacers, paired);
  return {
    layout: old.layout,
    flowing,
    collapsed,
    collapsedPages: old.collapsedPages,
    runs,
    decos,
    mapped,
  };
}
