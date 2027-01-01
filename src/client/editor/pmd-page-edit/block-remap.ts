import type { Node as PmNode } from "@tiptap/pm/model";
import { StepMap } from "@tiptap/pm/transform";
import { type DocLeaf, docLeaves } from "./leaves.js";

/**
 * Where each top-level block start of `before` went in `after`, matched by
 * block content rather than by the step map. A y-sync transaction (a remote
 * or Claude edit, an undo) replaces the whole document in one step, so its
 * mapping marks every position deleted; matching blocks keeps the blocks it
 * did not change. Blocks are matched as an unchanged run at each end, then in
 * order by equal content in between; a changed block joined to what
 * followed it then keeps its place; changed blocks left
 * over pair in order when each side has as many. Any other block maps to null.
 */
export function blockRemap(before: PmNode, after: PmNode): (pos: number) => number | null {
  return remapBlocks(before, after).map;
}

/** `blockRemap`, with the change's own map and the old starts it placed (`byDiff`). */
export interface BlockRemap {
  map: (pos: number) => number | null;
  /**
   * The document's one changed range as a step, when the two differ: what
   * a block placed by it (`byDiff`) maps its run positions through.
   */
  step: StepMap | null;
  /**
   * The old starts whose runs move through `step`: a block placed by where its
   * content lies against it (a join), or the one block changed in place.
   */
  byDiff: ReadonlySet<number>;
}

export function remapBlocks(before: PmNode, after: PmNode): BlockRemap {
  const a = starts(before);
  const b = starts(after);
  const to = new Map<number, number>();
  let head = 0;
  while (head < a.length && head < b.length && sameAt(a[head], b[head], 0)) {
    to.set(a[head].pos, b[head].pos);
    head++;
  }
  const shift = after.content.size - before.content.size;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    sameAt(a[a.length - 1 - tail], b[b.length - 1 - tail], shift)
  ) {
    to.set(a[a.length - 1 - tail].pos, b[b.length - 1 - tail].pos);
    tail++;
  }
  // In between, in order: each old block takes the next equal new one. Its
  // containers may differ (a sunk or lifted item): it is still that block, on
  // its own place, and the change is structural, so a layout follows within
  // the quiet time, typing or not, and sets its column (`syncStructural`;
  // PR 3027 review 3, finding 2; the mode's `coverDue`, review 12).
  let next = head;
  for (let i = head; i < a.length - tail; i++) {
    for (let j = next; j < b.length - tail; j++) {
      if (a[i].node.eq(b[j].node)) {
        to.set(a[i].pos, b[j].pos);
        next = j + 1;
        break;
      }
    }
  }
  // A changed block joined to what followed it keeps its start (`joined`;
  // Windows fault 1, 2027-01-01): undo of Enter, with the text typed just
  // before it in the same undo step, turns two changed blocks into one: the
  // new block's text is the old one's before the change plus the rest of the
  // block the change ends in (`joinsText`). A change that deletes a block and
  // edits the next is no join: both map to nothing (review 3). No "after" twin: a
  // block after the range whose content is unchanged is unchanged, since
  // `findDiffEnd` stops at a node whose markup differs.
  const step = changeStep(before, after);
  const taken = new Set(to.values());
  const byDiff = step
    ? placeByDiff(
        { before, after },
        a.slice(head, a.length - tail),
        b,
        b.slice(head, b.length - tail),
        step,
        to,
        taken,
      )
    : new Set<number>();
  // As many changed blocks on each side: each changed in place (an edit of
  // a paragraph), so each is the one at its place, as a step map would say.
  const gone = a.slice(head, a.length - tail).filter((x) => !to.has(x.pos));
  const added = b.slice(head, b.length - tail).filter((x) => !taken.has(x.pos));
  if (gone.length === added.length) gone.forEach((x, i) => to.set(x.pos, added[i].pos));
  // One block changed in place: its runs move through the change itself, so
  // those after the edit stay on their letters (PR 3025 review 3, finding 2).
  // Only when the change lies inside both blocks' text: a change of the
  // block's own markup (its level, its alignment) or one that runs past it
  // would squeeze its runs, so they move by the block's start (review 4).
  // With more, the one range spans several blocks, so the same.
  if (step && loneWithin(step, gone, added)) byDiff.add(gone[0].pos);
  return { map: (pos) => to.get(pos) ?? null, step, byDiff };
}

/**
 * The changed blocks of `gone` kept in place as `joined`, added to
 * `to` and `taken`; their starts. Only when the changed blocks differ in
 * number: with as many on each side the in-place pairing is right, and
 * keeps each block's runs moving by its start (plan rev 4, review round 3).
 */
function placeByDiff(
  docs: { before: PmNode; after: PmNode },
  gone: readonly { node: PmNode; pos: number }[],
  all: readonly { node: PmNode; pos: number }[],
  added: readonly { pos: number }[],
  step: StepMap,
  to: Map<number, number>,
  taken: Set<number>,
): Set<number> {
  const byDiff = new Set<number>();
  const unmatchedA = gone.filter((x) => !to.has(x.pos)).length;
  const unmatchedB = added.filter((x) => !taken.has(x.pos)).length;
  if (unmatchedA === unmatchedB) return byDiff;
  const at = new Map(all.map((x) => [x.pos, x.node]));
  for (const x of gone) {
    const there = at.get(x.pos);
    if (to.has(x.pos) || taken.has(x.pos) || !there || !joined(docs, x, there, step)) continue;
    to.set(x.pos, x.pos);
    taken.add(x.pos);
    byDiff.add(x.pos);
  }
  return byDiff;
}

/** One changed block on each side, and the change inside both. */
function loneWithin(
  step: StepMap,
  gone: readonly { node: PmNode; pos: number }[],
  added: readonly { node: PmNode; pos: number }[],
): boolean {
  return gone.length === 1 && added.length === 1 && within(step, gone[0], added[0]);
}

/** Whether `step`'s one range is a pure insert or delete inside `x`'s content before and `y`'s after. */
function within(
  step: StepMap,
  x: { node: PmNode; pos: number },
  y: { node: PmNode; pos: number },
): boolean {
  let out = false;
  step.forEach((start, endA, startB, endB) => {
    out =
      // A pure insert or delete: a replace folds separate edits into one
      // range, whose runs would squeeze (PR 3025 review 5, finding 1).
      (endA === start || endB === startB) &&
      start > x.pos &&
      endA < x.pos + x.node.nodeSize &&
      startB > y.pos &&
      endB < y.pos + y.node.nodeSize;
  });
  return out;
}

/**
 * Whether a leaf ending at `end` runs to `endB`: past it, or short of it by
 * closing tokens only (a leaf in a list item whose join the diff ends after
 * the list; PR 3025 review 6, finding 2).
 */
function runsTo(doc: PmNode, end: number, endB: number): boolean {
  for (let p = end; p < endB; p++) if (doc.resolve(p).nodeAfter) return false;
  return true;
}

/** The range where `before` and `after` differ, as one step; null when they are equal. */
function changeStep(before: PmNode, after: PmNode): StepMap | null {
  const start = before.content.findDiffStart(after.content);
  if (start === null) return null;
  const end = before.content.findDiffEnd(after.content);
  if (!end) return null;
  let { a: endA, b: endB } = end;
  // Repeated text at the edges can put the end before the start: as ProseMirror's own reading of a DOM change.
  const overlap = start - Math.min(endA, endB);
  if (overlap > 0) {
    endA += overlap;
    endB += overlap;
  }
  return new StepMap([start, endA - start, endB - start]);
}

/**
 * Whether the old block `x` and the new block `there`, both starting at
 * `x.pos`, read as one block joined to what followed it (undo of Enter):
 * its first character comes before the change, its own end is inside the
 * change (the boundary after it is gone), and the new block runs past the
 * change's end (it took in what followed). An insert or an edit inside the
 * block keeps its end outside the change, so it reads as nothing (PR 3025
 * review 1, finding 2). No split twin (redo of Enter): a diff cannot tell a
 * split with typed text from an insert before a block that begins alike,
 * so a split maps to nothing and both halves flow free until the layout
 * that a y-sync change starts at once (review 2, finding 3).
 */
function joined(
  docs: { before: PmNode; after: PmNode },
  x: { node: PmNode; pos: number },
  there: PmNode,
  step: StepMap,
): boolean {
  let out = false;
  step.forEach((start, endA, _startB, endB) => {
    out =
      x.pos + 1 < start &&
      x.pos + x.node.nodeSize <= endA &&
      runsTo(docs.after, x.pos + there.nodeSize, endB) &&
      joinsText(docs, x.pos, there, start, endA);
  });
  return out;
}

/**
 * The text evidence of a join: the new block's text is the old block's up to
 * the change, then the rest of the old block the change ends in. A delete of
 * one block with an edit of the next that begins alike adds or drops text of
 * its own, so it fails (PR 3025 review 3, finding 1).
 */
function joinsText(
  { before, after }: { before: PmNode; after: PmNode },
  pos: number,
  there: PmNode,
  start: number,
  endA: number,
): boolean {
  const $end = before.resolve(endA);
  // The change ends in a textblock, or between top-level blocks (a list
  // before the joined text differs in markup, so the diff stops there).
  if (!$end.parent.isTextblock && $end.depth > 0) return false;
  const tail = $end.parent.isTextblock ? $end.end() : endA;
  const text = (d: PmNode, from: number, to: number) => d.textBetween(from, to, "\n", "\ufffc");
  const now = text(after, pos + 1, pos + there.nodeSize - 1);
  const kept = text(before, pos + 1, start) + text(before, endA, tail);
  // Or every block the change covers, whole and in order, joined with no
  // break between them inside the change: an undo of several Enters (PR
  // 3025 reviews 5 and 6; breaks before the change, inside a list, stay).
  const all = text(before, pos + 1, start) + before.textBetween(start, tail, "", "\ufffc");
  return kept === now || all === now;
}

/**
 * Whether two leaves are one left in place by a change at one end: equal
 * content, the same containers, and moved by exactly `shift` (0 before the
 * change, the size change after it). Equal content alone is not enough: a
 * wrap, lift or sink of a list item or quote keeps every leaf equal while
 * moving it (PR 3027 review 1, finding 2).
 */
function sameAt(x: DocLeaf, y: DocLeaf, shift: number): boolean {
  return x.pos + shift === y.pos && x.node.eq(y.node) && sameContext(x, y);
}

export function sameContext(x: DocLeaf, y: DocLeaf): boolean {
  return x.context.length === y.context.length && x.context.every((k, i) => k === y.context[i]);
}

/** The leaves the mode places (`leaves.ts`), by start. */
function starts(doc: PmNode): readonly DocLeaf[] {
  return docLeaves(doc);
}

/**
 * A y-sync change as one replaced range: from the end of the unchanged
 * blocks at the start to the start of the unchanged ones at the end.
 * Decorations in the unchanged blocks map through it; the rest are dropped.
 */
export function syncStepMap(before: PmNode, after: PmNode): StepMap {
  const a = starts(before);
  const b = starts(after);
  let head = 0;
  while (head < a.length && head < b.length && sameAt(a[head], b[head], 0)) head++;
  const shift = after.content.size - before.content.size;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    sameAt(a[a.length - 1 - tail], b[b.length - 1 - tail], shift)
  )
    tail++;
  // From the end of the last unchanged leaf, the same place in both: the
  // container tokens before the first changed leaf can differ (PR 3027
  // review 6, finding 2).
  const from = head > 0 ? a[head - 1].pos + a[head - 1].node.nodeSize : 0;
  const oldEnd = tail > 0 ? a[a.length - tail].pos : before.content.size;
  const newEnd = tail > 0 ? b[b.length - tail].pos : after.content.size;
  return new StepMap([from, Math.max(0, oldEnd - from), Math.max(0, newEnd - from)]);
}
