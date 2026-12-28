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
import { blockModel, type ModelBlock } from "../../../shared/pmd/page-model.js";
import { type PmNodeLike, pairRuns, type RunBlock, textOfNode } from "../../utils/pmd-runs.js";
import {
  blockSpecs,
  type DecorationSpec,
  PE_BLOCK,
  PE_COLLAPSED,
  pairingPrefix,
} from "./decoration-specs.js";
import type { Spacers } from "./spacers.js";

/** Added to a once-paired block that now flows the browser's way. */
export const PE_FLOW = "pmd-pe-flow";

/** A layout as applied: its answer blocks, each with its model (null: refused, flows). */
export interface AppliedLayout {
  key: string;
  blocks: readonly RunBlock[];
  /** By answer ordinal. */
  models: ReadonlyMap<number, ModelBlock | null>;
}

/** The model for each answer block, built once from its own text when the layout is applied. */
export function modelsFor(
  doc: PmNode,
  blocks: readonly RunBlock[],
): Map<number, ModelBlock | null> {
  const top = topBlocks(doc);
  const pairs = pairRuns(
    top.map((t) => textOfNode(t.node as unknown as PmNodeLike)?.digest ?? null),
    blocks,
  );
  const out = new Map<number, ModelBlock | null>();
  for (const [index, rb] of pairs) {
    const text = textOfNode(top[index].node as unknown as PmNodeLike);
    const breaks = text?.parts.flatMap((p) => (p.leaf === "hardBreak" ? [p.from] : []));
    out.set(
      rb.ordinal,
      text ? blockModel(text.text, rb.runs, { drawn: headingIdTail(text), breaks }) : null,
    );
  }
  return out;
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

/** Every top-level block of `doc` paired with the applied layout and drawable. */
export function pairedBlocks(doc: PmNode, applied: AppliedLayout): PairedBlock[] {
  const top = topBlocks(doc);
  const pairs = pairRuns(
    top.map((t) => textOfNode(t.node as unknown as PmNodeLike)?.digest ?? null),
    applied.blocks,
  );
  const out: PairedBlock[] = [];
  for (const [index, rb] of pairs) {
    const model = applied.models.get(rb.ordinal);
    if (!model) continue;
    const { node, pos } = top[index];
    out.push({
      prefix: pairingPrefix(rb.ordinal),
      ordinal: rb.ordinal,
      model,
      pos,
      nodeSize: node.nodeSize,
    });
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
  const top = topBlocks(doc);
  const out: DecorationSpec[] = [];
  const placed = new Set<string>();
  const wanted = (pos: number) => !only || only.has(pos);
  for (const b of paired) {
    placed.add(b.prefix);
    if (wanted(b.pos)) out.push(...blockSpecs(b.model, b.prefix, b.pos, b.nodeSize));
  }
  const starts = new Map(top.map((t) => [t.pos, t.node]));
  for (const [prefix, pos] of flowing) {
    if (placed.has(prefix) || pos === null || !wanted(pos)) continue;
    out.push(...flowingSpecs(applied, prefix, pos, starts.get(pos), runs));
  }
  for (const pos of collapsed) {
    const node = pos === null ? undefined : starts.get(pos);
    if (node && pos !== null && wanted(pos))
      out.push({
        type: "node",
        from: pos,
        to: pos + node.nodeSize,
        classes: [PE_COLLAPSED],
        kind: "collapsed",
      });
  }
  return out;
}

/** A once-paired block's specs while it flows (none if its node or model is gone). */
function flowingSpecs(
  applied: AppliedLayout,
  prefix: string,
  pos: number,
  node: PmNode | undefined,
  runs: ReadonlyMap<string, readonly RunSpec[]>,
): DecorationSpec[] {
  const model = applied.models.get(Number(prefix.slice(2)));
  if (!node || !model) return [];
  const kept = runs.get(prefix) ?? modelRuns(model, prefix, pos, node.nodeSize);
  return flowSpecs(kept, pos, node.nodeSize);
}

export type RunSpec = Extract<DecorationSpec, { type: "inline" }>;

/** A block's run specs as the model places them, its block starting at `pos`. */
export function modelRuns(
  model: ModelBlock,
  prefix: string,
  pos: number,
  nodeSize: number,
): RunSpec[] {
  return blockSpecs(model, prefix, pos, nodeSize).filter(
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
    { type: "node", from: pos, to: pos + nodeSize, classes: [PE_BLOCK, PE_FLOW], kind: "block" },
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
    switch (s.type) {
      case "node":
        return Decoration.node(s.from, s.to, { class: s.classes.join(" ") });
      case "inline":
        return Decoration.inline(
          s.from,
          s.to,
          s.lang ? { class: s.classes.join(" "), lang: s.lang } : { class: s.classes.join(" ") },
          { inclusiveEnd: s.inclusiveEnd, inclusiveStart: s.inclusiveStart === true },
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
          { side: s.side, key: s.key },
        );
    }
  });
}
