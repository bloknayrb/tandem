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
 * every untouched node the same object), then widened to every block a step's
 * range reaches, as `changedStarts` counts them. Outside the middle, old and
 * new blocks pair one to one; inside it no block pairs.
 *
 * A "block" here is a leaf (`leaves.ts`): typing in one list item makes a
 * middle of that item, not of the list (lists-and-quotes plan L2b). A leaf
 * outside the middle keeps its node and its containers' kinds; a structural
 * edit (`structural.ts`: Tab, Enter in an item) takes the full path.
 */

import type { Node as PmNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { type PmNodeLike, textOfNode } from "../../utils/pmd-runs.js";
import { MANY_STEPS, touchedRanges } from "./changed-blocks.js";
import type { AppliedLayout, PairedBlock } from "./layout-decorations.js";
import { type DocLeaf, docLeaves, leafDigest } from "./leaves.js";
import { isStructural } from "./structural.js";

/** The edit's middle: old leaves `[head, oldEnd)`, new `[head, newEnd)`, by leaf index. */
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
  // An edit that moves leaves between containers (Tab, Enter in an item, a
  // wrap) is the full path's: untouched leaves move by other amounts than
  // the edit's, and their identities change. It lays out soon anyway.
  if (tr.steps.length > MANY_STEPS || isStructural(tr)) return null;
  const a = docLeaves(tr.before);
  const b = docLeaves(tr.doc);
  const delta = tr.doc.content.size - tr.before.content.size;
  const nA = a.length;
  const nB = b.length;
  let head = 0;
  while (head < nA && head < nB && sameLeaf(a[head], b[head], 0)) head++;
  let tail = 0;
  const cap = Math.min(nA, nB) - head;
  while (tail < cap && sameLeaf(a[nA - 1 - tail], b[nB - 1 - tail], delta)) tail++;
  for (const [x, y] of touchedRanges(tr.mapping, tr.steps)) {
    const [lo, hi] = touchedIndices(b, x, y);
    if (lo > hi) continue;
    head = Math.min(head, lo);
    tail = Math.min(tail, nB - 1 - hi);
  }
  const oldEnd = nA - tail;
  const newEnd = nB - tail;
  const answers = answerDigests(applied);
  const holds = (leaf: DocLeaf) => {
    const d = textOfNode(leaf.node as unknown as PmNodeLike)?.digest;
    return d != null && answers.has(leafDigest(d, leaf));
  };
  for (let i = head; i < oldEnd; i++) if (holds(a[i])) return null;
  for (let i = head; i < newEnd; i++) if (holds(b[i])) return null;
  const from = startOf(a, head, tr.before);
  const oldTo = startOf(a, oldEnd, tr.before);
  return { head, oldEnd, newEnd, from, oldTo, delta };
}

/** The same leaf on both sides: one node, moved by `shift`, in the same kinds of container. */
function sameLeaf(x: DocLeaf, y: DocLeaf, shift: number): boolean {
  if (x.node !== y.node || x.pos + shift !== y.pos) return false;
  if (x.context === y.context) return true;
  return x.context.length === y.context.length && x.context.every((k, i) => k === y.context[i]);
}

/** The first and last leaf indices a range `[x, y]` reaches, ends inclusive. */
function touchedIndices(leaves: readonly DocLeaf[], x: number, y: number): [number, number] {
  let lo = leaves.length;
  let hi = -1;
  // Stops at the first leaf past `y`: a key near the top reads few.
  for (let i = 0; i < leaves.length && leaves[i].pos <= y; i++) {
    if (leaves[i].pos + leaves[i].node.nodeSize >= x) {
      if (i < lo) lo = i;
      hi = i;
    }
  }
  return [lo, hi];
}

/**
 * Where leaf `i` starts, or the document's end past the last leaf. Between
 * two leaves lie only container tokens, which the middle leaves out:
 * positions in them move by the same shift as the leaf after. Past the last
 * leaf there is no leaf after, so the middle runs to the end (PR 3027
 * review 8, finding 3).
 */
function startOf(leaves: readonly DocLeaf[], i: number, doc: PmNode): number {
  return i < leaves.length ? leaves[i].pos : doc.content.size;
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

/** The starts of the middle's new leaves: the blocks to build again. */
export function middleStarts(m: Middle, doc: PmNode): Set<number> {
  const leaves = docLeaves(doc);
  const out = new Set<number>();
  for (let i = m.head; i < m.newEnd; i++) out.add(leaves[i].pos);
  return out;
}

/** The leaf just after the middle, whose \`afterFree\` the middle's last leaf decides. */
export function leafAfter(m: Middle, doc: PmNode): number | undefined {
  return docLeaves(doc)[m.newEnd]?.pos;
}

/**
 * The free textblocks after the middle whose column may come from it
 * (`Columns.for`): each takes its column from a drawn leaf before it
 * (`layoutSpecs`), which may now be another when a flowing leaf in the middle
 * was joined or split. A top-level one takes the last drawn top-level leaf's,
 * so the walk runs to the next drawn top-level leaf (PR 3027 review 6,
 * finding 1); a nested one takes the last drawn leaf's, or one in its own
 * list, so past the first drawn leaf only those in the middle's top-level
 * block still can (review 10, finding 5). The caller asks only when the
 * middle held a flowing leaf, before or after.
 */
export function columnTail(m: Middle, doc: PmNode, drawn: (pos: number) => boolean): number[] {
  const leaves = docLeaves(doc);
  // The middle's own top-level block: its last new leaf's, or, when it has
  // none (a deletion), the next leaf's (PR 3027 review 15, finding 4).
  const top = (m.newEnd > m.head ? leaves[m.newEnd - 1] : leaves[m.newEnd])?.top ?? -1;
  const out: number[] = [];
  let pastDrawn = false;
  for (let i = m.newEnd; i < leaves.length; i++) {
    const l = leaves[i];
    const nested = l.context.length > 0;
    // Past the first drawn leaf, another block's nested leaves are never
    // pushed: no drawn check for them (PR 3027 review 19, finding 1).
    if (nested && pastDrawn && l.top !== top) continue;
    if (drawn(l.pos)) {
      if (!nested) break;
      pastDrawn = true;
    } else if (l.node.isTextblock && (!nested || !pastDrawn || l.top === top)) out.push(l.pos);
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
  const leaves = docLeaves(doc);
  for (let i = m.head; i < m.newEnd; i++) {
    const at = leaves[i].pos;
    if (!hidden.has(at)) out.push({ at, page });
  }
  for (const d of old) if (d.at >= m.oldTo) out.push({ at: d.at + m.delta, page: d.page });
  return out;
}
