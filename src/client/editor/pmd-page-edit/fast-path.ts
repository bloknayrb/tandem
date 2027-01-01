/**
 * Steady typing's short way through `applyTr` (PR 4.6): an edit that cannot
 * change which blocks pair carries the pairing, the kept starts and the
 * browser-flow blocks forward by one shift instead of walking every block.
 *
 * The fact it rests on: `pairRuns` reads only the digests some answer block
 * has (its copy counts are per answer digest, and the rising subsequence
 * reads only the pairs). So when no block holding an answer digest is
 * removed, added or changed, the pairs are the ones before the edit, moved.
 *
 * The edit's middle is found by node identity (a local transaction keeps
 * every untouched top-level node the same object), then widened to every
 * block a step's range reaches, as `changedStarts` counts them. Outside the
 * middle, old and new blocks pair one to one; inside it no block pairs.
 */

import type { Node as PmNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { type PmNodeLike, textOfNode } from "../../utils/pmd-runs.js";
import { MANY_STEPS, touchedRanges } from "./changed-blocks.js";
import type { AppliedLayout, PairedBlock } from "./layout-decorations.js";

/** The edit's middle: old blocks `[head, oldEnd)`, new `[head, newEnd)`, by index. */
export interface Middle {
  head: number;
  oldEnd: number;
  newEnd: number;
  /** The middle's start (the same in both documents). */
  from: number;
  /** Its end in the old document; in the new one it is `oldTo + delta`. */
  oldTo: number;
  delta: number;
}

const digestsMemo = new WeakMap<AppliedLayout, ReadonlySet<string>>();
/** Every answer block's digest, model or not (`pairRuns` counts their copies). */
function answerDigests(applied: AppliedLayout): ReadonlySet<string> {
  let out = digestsMemo.get(applied);
  if (!out) digestsMemo.set(applied, (out = new Set(applied.blocks.map((b) => b.digest))));
  return out;
}

/**
 * The middle of a local transaction whose blocks there hold no answer digest
 * before or after, or null (the full path). The caller has checked it is not
 * a y-sync, not mid-composition, carries no layout meta and follows a state
 * that was not mapped.
 */
export function samePairing(tr: Transaction, applied: AppliedLayout): Middle | null {
  if (tr.steps.length > MANY_STEPS) return null;
  const a = tr.before;
  const b = tr.doc;
  const nA = a.childCount;
  const nB = b.childCount;
  let head = 0;
  while (head < nA && head < nB && a.child(head) === b.child(head)) head++;
  let tail = 0;
  const cap = Math.min(nA, nB) - head;
  while (tail < cap && a.child(nA - 1 - tail) === b.child(nB - 1 - tail)) tail++;
  for (const [x, y] of touchedRanges(tr.mapping, tr.steps)) {
    const [lo, hi] = touchedIndices(b, x, y);
    if (lo > hi) continue;
    head = Math.min(head, lo);
    tail = Math.min(tail, nB - 1 - hi);
  }
  const oldEnd = nA - tail;
  const newEnd = nB - tail;
  const answers = answerDigests(applied);
  const holds = (doc: PmNode, i: number) => {
    const d = textOfNode(doc.child(i) as unknown as PmNodeLike)?.digest;
    return d != null && answers.has(d);
  };
  for (let i = head; i < oldEnd; i++) if (holds(a, i)) return null;
  for (let i = head; i < newEnd; i++) if (holds(b, i)) return null;
  const from = startOf(a, head);
  const oldTo = startOf(a, oldEnd);
  return { head, oldEnd, newEnd, from, oldTo, delta: b.content.size - a.content.size };
}

/** The first and last child indices of `doc` a range `[x, y]` reaches, ends inclusive. */
function touchedIndices(doc: PmNode, x: number, y: number): [number, number] {
  let lo = doc.childCount;
  let hi = -1;
  // Stops at the first child past `y`: a key near the top reads few.
  for (let i = 0, pos = 0; i < doc.childCount && pos <= y; i++) {
    const size = doc.child(i).nodeSize;
    if (pos + size >= x) {
      if (i < lo) lo = i;
      hi = i;
    }
    pos += size;
  }
  return [lo, hi];
}

/** The start of child `i` of `doc` (its size past the last child). */
function startOf(doc: PmNode, i: number): number {
  let pos = 0;
  for (let k = 0; k < i; k++) pos += doc.child(k).nodeSize;
  return pos;
}

/** An old position moved past the middle: before it unchanged, after it shifted, inside it `move`d. */
export function across(
  m: Middle,
  pos: number | null,
  move: (pos: number | null) => number | null,
): number | null {
  if (pos === null) return null;
  if (pos < m.from) return pos;
  if (pos >= m.oldTo) return pos + m.delta;
  return move(pos);
}

/** The paired blocks after the edit: none is in the middle, so each keeps its place or shifts. */
export function pairedAcross(m: Middle, paired: readonly PairedBlock[]): readonly PairedBlock[] {
  if (m.delta === 0) return paired;
  return Object.freeze(
    paired.map((p) => (p.pos < m.from ? p : Object.freeze({ ...p, pos: p.pos + m.delta }))),
  );
}

/** The starts of the middle's new blocks: the blocks to build again. */
export function middleStarts(m: Middle, doc: PmNode): Set<number> {
  const out = new Set<number>();
  let pos = m.from;
  for (let i = m.head; i < m.newEnd; i++) {
    out.add(pos);
    pos += doc.child(i).nodeSize;
  }
  return out;
}

/**
 * The free textblocks right after the middle, up to the next paired or
 * flowing block (`drawn`, new starts): each takes its column from the drawn
 * block before it (`layoutSpecs`), which may now be another when a flowing
 * block in the middle was joined or split. The caller asks only when the
 * middle held a flowing block, before or after.
 */
export function columnTail(m: Middle, doc: PmNode, drawn: (pos: number) => boolean): number[] {
  const out: number[] = [];
  let pos = m.oldTo + m.delta;
  for (let i = m.newEnd; i < doc.childCount && !drawn(pos); i++) {
    const node = doc.child(i);
    if (node.isTextblock) out.push(pos);
    pos += node.nodeSize;
  }
  return out;
}

/**
 * The page the middle's blocks lie on, old or new (none is paired, and the
 * paired blocks around them are the same): the last page of the paired block
 * before, or the first of the one after when none comes before, as
 * `blockKeys` places them. Empty when the middle is empty on both sides.
 */
export function middlePages(m: Middle, paired: readonly PairedBlock[]): Set<number> {
  if (m.head === m.oldEnd && m.head === m.newEnd) return new Set();
  let before: PairedBlock | undefined;
  let after: PairedBlock | undefined;
  for (const p of paired) {
    if (p.pos < m.from) before = p;
    else if (!after) after = p;
  }
  const lines = before?.model.lines;
  const page = lines ? lines[lines.length - 1].page : (after?.model.lines[0].page ?? 0);
  return new Set([page]);
}

/** The browser-flow blocks after the edit, from the ones before it (`disturbersOf`'s rule). */
export function disturbersAcross(
  m: Middle,
  doc: PmNode,
  old: readonly { at: number; page: number }[],
  paired: readonly PairedBlock[],
  hidden: ReadonlySet<number | null>,
): { at: number; page: number }[] {
  const out = old.filter((d) => d.at < m.from);
  const page = [...middlePages(m, paired)][0];
  let pos = m.from;
  for (let i = m.head; i < m.newEnd; i++) {
    if (!hidden.has(pos)) out.push({ at: pos, page });
    pos += doc.child(i).nodeSize;
  }
  for (const d of old) if (d.at >= m.oldTo) out.push({ at: d.at + m.delta, page: d.page });
  return out;
}
