/**
 * The page-editing plugin's decorations for one document state (plan step 4
 * §1): every top-level block paired with the applied layout gets its full
 * specs; a block that was paired when the layout was applied but no longer is
 * (its text changed) flows the browser's way, keeping only its runs' fonts so
 * a keystroke never jumps the text to the UI font; every other block is left
 * alone.
 *
 * Pairing is re-run over the whole document on each change (cheap: digests
 * only), because one keystroke can change a digest's copy count and so unpair
 * blocks whose text did not change.
 */
import type { Node as PmNode } from "@tiptap/pm/model";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { headingIdTail } from "../../../shared/pmd/block-digest.js";
import {
  blockModel,
  type ModelBlock,
  type ModelLine,
  PX_PER_PT,
} from "../../../shared/pmd/page-model.js";
import { type PmNodeLike, pairRuns, type RunBlock, textOfNode } from "../../utils/pmd-runs.js";
import { paragraphSoftOffsets } from "../extensions/soft-offsets.js";
import { type BlockIds, ordinalOf, prefixOf } from "./block-ids.js";
import { blockSpecs, type DecorationSpec, PE_FLOW, PE_FREE } from "./decoration-specs.js";
import type { Spacers } from "./spacers.js";

export { PE_FLOW };

/** A layout as applied: its answer blocks, each with its model (null: refused, flows). */
export interface AppliedLayout {
  key: string;
  blocks: readonly RunBlock[];
  /** By answer ordinal. */
  models: ReadonlyMap<number, ModelBlock | null>;
  /** Each block's prefix (`block-ids.ts`), given when the state applies the layout. */
  ids?: BlockIds;
}

/**
 * The model for each answer block, built once from its own text when the
 * layout is applied. `strutReach` gives, by a top-level block's start, the
 * CSS px its own strut needs between the line before and its first baseline
 * (the column-order rule below; anything not a finite positive number counts
 * as none).
 */
export function modelsFor(
  doc: PmNode,
  blocks: readonly RunBlock[],
  strutReach: (pos: number) => number = () => Number.NaN,
): Map<number, ModelBlock | null> {
  const top = topBlocks(doc);
  const pairs = pairRuns(
    top.map((t) => textOfNode(t.node as unknown as PmNodeLike)?.digest ?? null),
    blocks,
  );
  const out = new Map<number, ModelBlock | null>();
  let before: ModelBlock | null = null;
  for (const [index, rb] of [...pairs].sort(([a], [b]) => a - b)) {
    const { node, pos } = top[index];
    const text = textOfNode(node as unknown as PmNodeLike);
    const breaks = text?.parts.flatMap((p) => (p.leaf === "hardBreak" ? [p.from] : []));
    const softs = paragraphSoftOffsets(node);
    const model = text
      ? blockModel(text.text, rb.runs, { drawn: headingIdTail(text), breaks, softs })
      : null;
    const placed: ModelBlock | null =
      model && (!before || reachable(before, model, () => strutReach(pos))) ? model : null;
    out.set(rb.ordinal, placed);
    if (placed) before = placed;
  }
  return out;
}

/**
 * Whether a block's first line can be placed after the block placed before it
 * in the editor's order (fault 6 of the 01-01 findings: a second column starts
 * above the first one's end). Blocks stack in flow and a spacer never goes
 * below zero, so a line above, or too little below, the line before cannot be
 * reached: such a block is left to the page's drawing rather than ending the
 * mode. "Too little" is less than the largest of the two lines' sizes, or less
 * than the block's own strut needs (`reach`, measured from its face by
 * `strutReach` in apply-layout.ts: about 0.6 of the editor's font size for
 * common faces, so 10 pt type on 12 pt leading stays placed). A block that
 * passes and still cannot be reached ends the mode, as before.
 */
export function reachable(before: ModelBlock, next: ModelBlock, reach: () => number): boolean {
  const last = before.lines[before.lines.length - 1];
  const first = next.lines[0];
  if (first.page !== last.page) return first.page > last.page;
  const size = (m: ModelBlock, l: ModelLine) => (m.runs[l.words[0].run]?.size ?? 0) * PX_PER_PT;
  const gap = first.baseline - last.baseline;
  if (gap < Math.max(size(before, last), size(next, first))) return false;
  // Read only when the lines alone allow it: it is a style read per block.
  const own = reach();
  return !(Number.isFinite(own) && own > 0 && gap < own);
}

export function topBlocks(doc: PmNode): { node: PmNode; pos: number }[] {
  const out: { node: PmNode; pos: number }[] = [];
  doc.forEach((node, pos) => out.push({ node, pos }));
  return out;
}

export interface PairedBlock {
  prefix: string;
  ordinal: number;
  model: ModelBlock;
  pos: number;
  nodeSize: number;
}

const pairedMemo = new WeakMap<PmNode, WeakMap<AppliedLayout, readonly PairedBlock[]>>();

/**
 * Every top-level block of `doc` paired with the applied layout and drawable.
 * Worked out once per (document, layout): a keystroke asks for it from the
 * state, the guards and the view, and it walks every block. Both inputs are
 * immutable (a document node, and an applied layout that a re-layout replaces
 * rather than changes), and the answer is frozen.
 */
export function pairedBlocks(doc: PmNode, applied: AppliedLayout): readonly PairedBlock[] {
  let byLayout = pairedMemo.get(doc);
  if (!byLayout) pairedMemo.set(doc, (byLayout = new WeakMap()));
  let out = byLayout.get(applied);
  if (!out) byLayout.set(applied, (out = Object.freeze(pairedAnew(doc, applied))));
  return out;
}

/** `pairedBlocks` for `doc`, worked out another way (`fast-path.ts`); kept only if none is. */
export function seedPaired(
  doc: PmNode,
  applied: AppliedLayout,
  paired: readonly PairedBlock[],
): void {
  let byLayout = pairedMemo.get(doc);
  if (!byLayout) pairedMemo.set(doc, (byLayout = new WeakMap()));
  if (!byLayout.has(applied)) byLayout.set(applied, paired);
}

/** Each answer block's start in `doc` as the layout pairs it (no prefixes: `block-ids.ts` uses it). */
export function pairedStarts(doc: PmNode, applied: AppliedLayout): Map<number, number> {
  const top = topBlocks(doc);
  const pairs = pairRuns(
    top.map((t) => textOfNode(t.node as unknown as PmNodeLike)?.digest ?? null),
    applied.blocks,
  );
  return new Map([...pairs].map(([index, rb]) => [rb.ordinal, top[index].pos]));
}

/**
 * The answer blocks the layout pairs in `doc` that have a model, by ordinal
 * only: for the dispatcher, whose layout object gets its prefixes only as
 * the state's own copy (`withIds`), so working them out on it would be waste.
 */
export function pairedModels(
  doc: PmNode,
  applied: AppliedLayout,
): { ordinal: number; model: ModelBlock }[] {
  return [...pairedStarts(doc, applied).keys()].flatMap((ordinal) => {
    const model = applied.models.get(ordinal);
    return model ? [{ ordinal, model }] : [];
  });
}

/**
 * Whether `unsupportedStarts` names the top-level block at `start`, judged by
 * its model alone: for the dispatcher's layout, which has no prefixes yet
 * (`pairedModels`), so none are worked out for one block's question.
 */
export function collapsesAt(doc: PmNode, applied: AppliedLayout, start: number): boolean {
  const node = doc.nodeAt(start);
  if (!node || (node.isTextblock && node.content.size === 0)) return false;
  for (const [ordinal, pos] of pairedStarts(doc, applied))
    if (pos === start) return !applied.models.get(ordinal);
  return true;
}

function pairedAnew(doc: PmNode, applied: AppliedLayout): PairedBlock[] {
  const top = topBlocks(doc);
  const pairs = pairRuns(
    top.map((t) => textOfNode(t.node as unknown as PmNodeLike)?.digest ?? null),
    applied.blocks,
  );
  const out: PairedBlock[] = [];
  for (const [index, rb] of pairs) {
    const model = applied.models.get(rb.ordinal);
    const prefix = prefixOf(applied, rb.ordinal);
    if (!model || prefix === null) continue;
    const { node, pos } = top[index];
    out.push(
      Object.freeze({
        prefix,
        ordinal: rb.ordinal,
        model,
        pos,
        nodeSize: node.nodeSize,
      }),
    );
  }
  return out;
}

/**
 * The top-level blocks of `doc` the applied layout cannot place (not paired,
 * or refused by the model), by start: collapsed while the layout is applied,
 * the page drawing showing them. Only these collapse (plan §6): a block the
 * user adds or changes later flows the browser's way, visibly.
 */
export function unsupportedStarts(doc: PmNode, applied: AppliedLayout): number[] {
  const placed = new Set(pairedBlocks(doc, applied).map((b) => b.pos));
  // An empty paragraph or heading has no runs to pair, and nothing of it is
  // drawn: it flows, so the caret can go there and typing in it works.
  return topBlocks(doc)
    .filter((t) => !placed.has(t.pos) && !(t.node.isTextblock && t.node.content.size === 0))
    .map((t) => t.pos);
}

/**
 * The top-level blocks in browser flow (neither paired nor collapsed), each
 * with the page it sits on: the last page of the paired block before it, or
 * the first page of the one after when none comes before.
 */
export function disturbersOf(
  doc: PmNode,
  paired: readonly PairedBlock[],
  collapsed: readonly (number | null)[],
): { at: number; page: number }[] {
  const pairedAt = new Map(paired.map((b) => [b.pos, b]));
  const hidden = new Set(collapsed);
  const out: { at: number; page: number }[] = [];
  const pending: number[] = [];
  let last: number | null = null;
  for (const t of topBlocks(doc)) {
    const b = pairedAt.get(t.pos);
    if (b) {
      for (const at of pending.splice(0)) out.push({ at, page: b.model.lines[0].page });
      last = b.model.lines[b.model.lines.length - 1].page;
    } else if (!hidden.has(t.pos)) {
      if (last === null) pending.push(t.pos);
      else out.push({ at: t.pos, page: last });
    }
  }
  for (const at of pending) out.push({ at, page: 0 });
  return out;
}

/**
 * The specs for `doc`: `flowing` maps each prefix whose block was paired at
 * apply time to that block's start, mapped through every edit since (null
 * once its block is gone); `collapsed` holds the starts of the blocks that
 * were unsupported at apply time, mapped the same way; `only`, when given,
 * keeps the specs of the blocks starting there (pairing stays global).
 */
export function layoutSpecs(
  doc: PmNode,
  applied: AppliedLayout,
  flowing: ReadonlyMap<string, number | null>,
  collapsed: readonly (number | null)[] = [],
  runs: ReadonlyMap<string, readonly RunSpec[]> = new Map(),
  paired: readonly PairedBlock[] = pairedBlocks(doc, applied),
  only?: ReadonlySet<number>,
): DecorationSpec[] {
  const out: DecorationSpec[] = [];
  const placed = new Set(paired.map((b) => b.prefix));
  const pairedAt = new Map(paired.map((b) => [b.pos, b]));
  const flowsAt = new Map<number, string[]>();
  for (const [prefix, pos] of flowing) {
    if (placed.has(prefix) || pos === null || pairedAt.has(pos)) continue;
    flowsAt.set(pos, [...(flowsAt.get(pos) ?? []), prefix]);
  }
  const hidden = new Set(collapsed);
  doc.forEach((node, pos) => {
    if (!wantedAt(only, pos)) return;
    const b = pairedAt.get(pos);
    // Paired wins: a stale flowing or collapsed start on a paired block adds nothing.
    if (b) {
      out.push(...blockSpecs(b.model, b.prefix, b.pos));
      return;
    }
    // A collapsed block carries nothing, even if a flowing start mapped onto it
    // (a remote join into it): the drawing shows its text, so drawn again it
    // would show twice (rule 4), and `disturbersOf` counts it as hidden too.
    // The base sheet collapses every top-level block that is neither paired
    // (it holds spacers), flowing nor free.
    if (hidden.has(pos)) return;
    const flow = (flowsAt.get(pos) ?? []).flatMap((prefix) =>
      flowingSpecs(applied, prefix, pos, node, runs),
    );
    out.push(...flow);
    // Anything else is free, so the caret can go there.
    if (flow.length === 0) out.push(freeSpec(node, pos));
  });
  return out;
}

function wantedAt(only: ReadonlySet<number> | undefined, pos: number): boolean {
  return !only || only.has(pos);
}

function freeSpec(node: PmNode, pos: number): DecorationSpec {
  return { type: "node", from: pos, to: pos + node.nodeSize, classes: [PE_FREE], kind: "block" };
}

/** A once-paired block's specs while it flows (none if its node or model is gone). */
function flowingSpecs(
  applied: AppliedLayout,
  prefix: string,
  pos: number,
  node: PmNode | undefined,
  runs: ReadonlyMap<string, readonly RunSpec[]>,
): DecorationSpec[] {
  const ordinal = ordinalOf(applied, prefix);
  const model = ordinal === null ? undefined : applied.models.get(ordinal);
  if (!node || !model) return [];
  const kept = runs.get(prefix) ?? modelRuns(model, prefix, pos);
  return flowSpecs(kept, pos, node.nodeSize);
}

export type RunSpec = Extract<DecorationSpec, { type: "inline" }>;

/** A block's run specs as the model places them, its block starting at `pos`. */
export function modelRuns(model: ModelBlock, prefix: string, pos: number): RunSpec[] {
  return blockSpecs(model, prefix, pos).filter(
    (s): s is RunSpec => s.type === "inline" && s.kind === "run",
  );
}

/**
 * Run specs carried through an edit: each end mapped as its decoration would
 * be (text typed at a run's end joins it when the run is inclusive there, and
 * text typed at the block's start joins a first run that starts it). The first run is
 * kept at zero length when its text is all deleted, so text typed into the
 * emptied block grows it again.
 */
export function mapRuns(
  runs: readonly RunSpec[],
  map: (pos: number, assoc: number) => number,
): RunSpec[] {
  const out: RunSpec[] = [];
  runs.forEach((r, i) => {
    const first = i === 0;
    // Only a run that starts the block takes text typed at its start, as in a paired block.
    const from = map(r.from, r.inclusiveStart ? -1 : 1);
    const to = map(r.to, r.inclusiveEnd ? 1 : -1);
    if (to > from) out.push({ ...r, from, to });
    else if (first) out.push({ ...r, from, to: from });
  });
  return out;
}

/**
 * A once-paired block in browser flow: its node marked, and each run's font
 * kept over its span, mapped through every edit since it stopped pairing.
 */
function flowSpecs(runs: readonly RunSpec[], pos: number, nodeSize: number): DecorationSpec[] {
  const end = pos + nodeSize - 1;
  const out: DecorationSpec[] = [
    { type: "node", from: pos, to: pos + nodeSize, classes: [PE_FLOW], kind: "block" },
  ];
  for (const s of runs) {
    const from = Math.max(s.from, pos + 1);
    const to = Math.min(s.to, end);
    if (to > from) out.push({ ...s, from, to });
  }
  return out;
}

/**
 * The specs as ProseMirror decorations; a widget is an `aria-hidden` element
 * with its classes, and a spacer's element is handed to `spacers`, which
 * gives it its height (`spacers.ts`).
 */
export function toDecorationSet(
  doc: PmNode,
  specs: readonly DecorationSpec[],
  spacers?: Spacers,
): DecorationSet {
  return DecorationSet.create(doc, toDecorations(specs, spacers));
}

/** The specs as ProseMirror decorations (see `toDecorationSet`). */
export function toDecorations(specs: readonly DecorationSpec[], spacers?: Spacers): Decoration[] {
  return specs.map((s) => {
    // `pe`: the spec less its place, so a rebuilt decoration can be told equal
    // to one already in the set (`replaceBlocks`) without ProseMirror internals.
    const pe = signature(s);
    switch (s.type) {
      case "node":
        return Decoration.node(s.from, s.to, { class: s.classes.join(" ") }, { pe });
      case "inline":
        return Decoration.inline(
          s.from,
          s.to,
          s.lang ? { class: s.classes.join(" "), lang: s.lang } : { class: s.classes.join(" ") },
          { inclusiveEnd: s.inclusiveEnd, inclusiveStart: s.inclusiveStart === true, pe },
        );
      case "widget":
        return Decoration.widget(
          s.at,
          () => {
            const el = document.createElement(s.element);
            el.className = s.classes.join(" ");
            el.setAttribute("aria-hidden", "true");
            if (s.kind === "break" && s.key) spacers?.adopt(s.key, el);
            return el;
          },
          { side: s.side, key: s.key, pe },
        );
    }
  });
}

/** A spec without its position: two decorations at one place are equal when this is. */
function signature(s: DecorationSpec): string {
  switch (s.type) {
    case "node":
      return `n|${s.classes.join(" ")}`;
    case "inline":
      return `i|${s.classes.join(" ")}|${s.lang ?? ""}|${s.inclusiveStart === true}|${s.inclusiveEnd}`;
    case "widget":
      return `w|${s.key}|${s.side}|${s.element}|${s.classes.join(" ")}`;
  }
}
