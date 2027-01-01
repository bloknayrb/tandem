/**
 * Which edits change the leaves (lists-and-quotes plan L2b, items 4 and C7,
 * R2-2, R3-2). Such an edit lays out soon rather than at the typing pause, so
 * a new item gets its marker and an indented one its place quickly.
 *
 * Judged from the steps, never by walking the document: a step counts when a
 * list, item or quote is among the ancestors at its start or end, in the
 * document before it or after it, and it is a `ReplaceAroundStep` (wrap, lift,
 * sink), an `AttrStep` on a container (an ordered list's start, a checkbox),
 * or a `ReplaceStep` whose ends are not in one textblock or whose slice holds
 * a block or is open (Enter splitting an item, a join, a paste of paragraphs).
 * Typing in one leaf is none, and so is anything outside containers: a file
 * without lists lays out as it did.
 */
import type { Node as PmNode, ResolvedPos } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { AttrStep, ReplaceAroundStep, ReplaceStep, type Step } from "@tiptap/pm/transform";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import { sameContext } from "./block-remap.js";
import { type DocLeaf, docLeaves, WINDOW_CONTAINERS } from "./leaves.js";

function inContainer($pos: ResolvedPos): boolean {
  for (let d = $pos.depth; d > 0; d--)
    if (WINDOW_CONTAINERS.has($pos.node(d).type.name)) return true;
  return false;
}

/** `pos` resolved in `doc`, or null past its end (a step can shrink the document). */
function at(doc: PmNode, pos: number): ResolvedPos | null {
  return pos >= 0 && pos <= doc.content.size ? doc.resolve(pos) : null;
}

function touchesContainer(
  before: PmNode,
  after: PmNode,
  from: number,
  to: number,
  map: (p: number, assoc?: number) => number,
): boolean {
  for (const $p of [at(before, from), at(before, to), at(after, map(from)), at(after, map(to))])
    if ($p && inContainer($p)) return true;
  // Or a container the step removes whole, between two top-level blocks
  // (PR 3027 review 3, finding 4), or inserts whole, as a pasted list
  // (PR 3027 review 7, finding 2).
  return holdsContainer(before, from, to) || holdsContainer(after, map(from, -1), map(to, 1));
}

function holdsContainer(doc: PmNode, from: number, to: number): boolean {
  let holds = false;
  const end = Math.min(to, doc.content.size);
  if (from < end)
    doc.nodesBetween(from, end, (n) => {
      if (WINDOW_CONTAINERS.has(n.type.name)) holds = true;
      return !holds;
    });
  return holds;
}

function crossesBlocks(step: ReplaceStep, doc: PmNode): boolean {
  const { slice } = step;
  // An open slice of one textblock's inline content (a word pasted, an input
  // method's or autocorrect's change read back from the page) changes no
  // leaf when it lands in one textblock (PR 3027 review 18, finding 2).
  if ((slice.openStart > 0 || slice.openEnd > 0) && !inlineSlice(slice)) return true;
  let block = false;
  if (slice.openStart === 0)
    slice.content.forEach((n) => {
      if (n.isBlock) block = true;
    });
  if (block) return true;
  const $from = at(doc, step.from);
  const $to = at(doc, step.to);
  // A step between blocks (not inside a textblock) removes or moves whole
  // items, as Shift+Down then Delete, or deleting a node-selected item.
  if (!$from || !$to || !$from.parent.isTextblock || !$to.parent.isTextblock) return true;
  return !$from.sameParent($to);
}

/** Whether `slice` is only inline content, opened down through single nodes to one textblock. */
function inlineSlice(slice: ReplaceStep["slice"]): boolean {
  if (slice.openStart !== slice.openEnd) return false;
  let frag = slice.content;
  for (let d = 0; d < slice.openStart; d++) {
    if (frag.childCount !== 1) return false;
    const n = frag.child(0);
    if (d === slice.openStart - 1) return n.isTextblock;
    if (n.isTextblock) return false;
    frag = n.content;
  }
  return true;
}

/** The kinds of step that can change the leaves, by what the step is. */
function maybeStructural(step: Step, doc: PmNode): boolean {
  if (step instanceof ReplaceAroundStep) return true;
  if (step instanceof AttrStep) {
    const node = doc.nodeAt(step.pos);
    return !!node && WINDOW_CONTAINERS.has(node.type.name);
  }
  if (step instanceof ReplaceStep) return crossesBlocks(step, doc);
  return false;
}

/** True when the transaction changes which leaves there are or any leaf's containers. */
export function isStructural(tr: Transaction): boolean {
  if (!tr.docChanged || WINDOW_CONTAINERS.size === 0) return false;
  if (tr.getMeta(ySyncPluginKey) !== undefined) return syncStructural(tr.before, tr.doc);
  for (let i = 0; i < tr.steps.length; i++) {
    const step = tr.steps[i];
    const before = tr.docs[i];
    const after = i + 1 < tr.docs.length ? tr.docs[i + 1] : tr.doc;
    if (!maybeStructural(step, before)) continue;
    const range = stepRange(step);
    if (!range) continue;
    const map = step.getMap();
    if (touchesContainer(before, after, range.from, range.to, (p, side) => map.map(p, side)))
      return true;
  }
  return false;
}

function stepRange(step: Step): { from: number; to: number } | null {
  if (step instanceof ReplaceStep || step instanceof ReplaceAroundStep)
    return { from: step.from, to: step.to };
  if (step instanceof AttrStep) return { from: step.pos, to: step.pos + 1 };
  return null;
}

/**
 * A y-sync transaction (an undo or redo, a remote or Claude's edit) replaces
 * the whole document in one step, whose ends sit at depth 0: judged instead
 * by its leaves, when their number or any one's containers changed and a
 * changed leaf, on either side, is in a list or quote (PR 3027 review 1,
 * finding 3: undo of Enter in a list). The changed leaves are those between
 * the unchanged ones at each end, so a paragraph added or removed next to a
 * list is not (PR 3027 review 8, finding 2).
 */
export function syncStructural(before: PmNode, after: PmNode): boolean {
  const a = docLeaves(before);
  const b = docLeaves(after);
  const same = (x: DocLeaf, y: DocLeaf) => sameContext(x, y) && x.node.eq(y.node);
  const contextsSame = a.length === b.length && a.every((x, i) => sameContext(x, b[i]));
  // A container's attributes (a task ticked, a list's start) are drawn too,
  // as a local change to them counts (PR 3027 review 14, finding 1).
  if (contextsSame) return !sameContainers(before, after);
  let head = 0;
  while (head < a.length && head < b.length && same(a[head], b[head])) head++;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    same(a[a.length - 1 - tail], b[b.length - 1 - tail])
  )
    tail++;
  const inside = (l: DocLeaf) => l.context.length > 0;
  if (a.slice(head, a.length - tail).some(inside) || b.slice(head, b.length - tail).some(inside))
    return true;
  // A top-level paragraph gone from between two lists merges them, which
  // renumbers the second (PR 3027 review 16, finding 1).
  return !sameContainers(before, after);
}

/**
 * Whether every list, item or quote keeps its kind, attributes and number of
 * children, in order (a task ticked, a list's start, two lists merged; PR
 * 3027 review 14, finding 1, and review 16, finding 1). A top-level block
 * y-sync left as it was is the same node object, so when the top level keeps
 * its length only the changed blocks are walked (review 15, finding 5).
 */
function sameContainers(before: PmNode, after: PmNode): boolean {
  if (before.childCount !== after.childCount) return sameShape(shapeOf(before), shapeOf(after));
  for (let i = 0; i < before.childCount; i++) {
    const x = before.child(i);
    const y = after.child(i);
    if (x !== y && !sameShape(shapeOf(x), shapeOf(y))) return false;
  }
  return true;
}

/** The lists, items and quotes at or under `top`, in order, with their attributes and sizes. */
function shapeOf(top: PmNode): { name: string; attrs: PmNode["attrs"]; n: number }[] {
  const out: { name: string; attrs: PmNode["attrs"]; n: number }[] = [];
  const walk = (n: PmNode) => {
    if (!WINDOW_CONTAINERS.has(n.type.name)) {
      if (n === top && n.type.name === "doc") n.forEach(walk);
      return;
    }
    out.push({ name: n.type.name, attrs: n.attrs, n: n.childCount });
    n.forEach(walk);
  };
  walk(top);
  return out;
}

function sameShape(x: ReturnType<typeof shapeOf>, y: ReturnType<typeof shapeOf>): boolean {
  return (
    x.length === y.length &&
    x.every((v, i) => v.name === y[i].name && v.n === y[i].n && sameAttrs(v.attrs, y[i].attrs))
  );
}

function sameAttrs(a: PmNode["attrs"], b: PmNode["attrs"]): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k]);
}
