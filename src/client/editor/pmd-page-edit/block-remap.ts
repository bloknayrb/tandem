import type { Node as PmNode } from "@tiptap/pm/model";
import { StepMap } from "@tiptap/pm/transform";

/**
 * Where each top-level block start of `before` went in `after`, matched by
 * block content rather than by the step map. A y-sync transaction (a remote
 * or Claude edit, an undo) replaces the whole document in one step, so its
 * mapping marks every position deleted; matching blocks keeps the blocks it
 * did not change. Blocks are matched as an unchanged run at each end, then in
 * order by equal content in between; changed blocks left over pair in
 * order when each side has as many. Any other block maps to null.
 */
export function blockRemap(before: PmNode, after: PmNode): (pos: number) => number | null {
  const a = starts(before);
  const b = starts(after);
  const to = new Map<number, number>();
  let head = 0;
  while (head < a.length && head < b.length && a[head].node.eq(b[head].node)) {
    to.set(a[head].pos, b[head].pos);
    head++;
  }
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail].node.eq(b[b.length - 1 - tail].node)
  ) {
    to.set(a[a.length - 1 - tail].pos, b[b.length - 1 - tail].pos);
    tail++;
  }
  // In between, in order: each old block takes the next equal new one.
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
  // As many changed blocks on each side: each changed in place (an edit of
  // a paragraph), so each is the one at its place, as a step map would say.
  const gone = a.slice(head, a.length - tail).filter((x) => !to.has(x.pos));
  const taken = new Set(to.values());
  const added = b.slice(head, b.length - tail).filter((x) => !taken.has(x.pos));
  if (gone.length === added.length) gone.forEach((x, i) => to.set(x.pos, added[i].pos));
  return (pos) => to.get(pos) ?? null;
}

function starts(doc: PmNode): { node: PmNode; pos: number }[] {
  const out: { node: PmNode; pos: number }[] = [];
  doc.forEach((node, pos) => out.push({ node, pos }));
  return out;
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
  while (head < a.length && head < b.length && a[head].node.eq(b[head].node)) head++;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail].node.eq(b[b.length - 1 - tail].node)
  )
    tail++;
  const from = head < a.length ? a[head].pos : before.content.size;
  const oldEnd = tail > 0 ? a[a.length - tail].pos : before.content.size;
  const newEnd = tail > 0 ? b[b.length - tail].pos : after.content.size;
  return new StepMap([from, oldEnd - from, newEnd - from]);
}
