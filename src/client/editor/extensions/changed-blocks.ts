import type { Node as PmNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { Mapping, StepMap } from "@tiptap/pm/transform";
import type { Decoration, DecorationSet } from "@tiptap/pm/view";

/**
 * `old` brought up to `tr.doc`, re-reading only the blocks that differ.
 * `collect` gives the decorations of the blocks from `from` to `to`. Found by
 * comparing the documents, not from the steps: a remote edit replaces the whole
 * document in one step, and a full build is slow in a long one.
 */
export function updateChangedBlocks(
  tr: Transaction,
  old: DecorationSet,
  collect: (doc: PmNode, from: number, to: number) => Decoration[],
): DecorationSet {
  const [before, after] = [tr.before.content, tr.doc.content];
  const start = before.findDiffStart(after);
  const end = before.findDiffEnd(after);
  if (start === null || !end) return old;
  // The two searches can meet inside repeated text; keep the span forwards.
  const overlap = Math.max(0, start - Math.min(end.a, end.b));
  const [endBefore, endAfter] = [end.a + overlap, end.b + overlap];
  const map = new StepMap([start, endBefore - start, endAfter - start]);
  const mapped = old.map(new Mapping([map]), tr.doc);
  // Out to whole blocks: a block that turned into code has to lose all of its own.
  const from = blockStart(tr.doc, start);
  const to = blockEnd(tr.doc, endAfter);
  return mapped.remove(mapped.find(from, to)).add(tr.doc, collect(tr.doc, from, to));
}

/** Where the top-level block holding `pos` starts. */
function blockStart(doc: PmNode, pos: number): number {
  const $pos = doc.resolve(pos);
  return $pos.depth === 0 ? pos : $pos.before(1);
}

/** Where the top-level block holding `pos` ends. */
function blockEnd(doc: PmNode, pos: number): number {
  const $pos = doc.resolve(pos);
  return $pos.depth === 0 ? pos : $pos.after(1);
}
