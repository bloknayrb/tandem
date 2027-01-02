/**
 * The window's leaves (lists-and-quotes plan, L2a): the blocks page editing
 * pairs, places and collapses one at a time. A leaf is a block whose
 * ancestors are all containers (`shared/pmd/leaf-walk.ts`, which the pages
 * worker walks the same way). Every place the mode used to take "a top-level
 * block" now takes a leaf.
 *
 * `WINDOW_CONTAINERS` is the set walked into: lists, items and quotes (L2b).
 */
import type { Node as PmNode, ResolvedPos } from "@tiptap/pm/model";
import { CONTAINER_ELEMENTS } from "../../../shared/pmd/containers.js";
import {
  CONTAINERS,
  type LeafAccess,
  layoutPathsOf,
  leavesOf,
  MAX_LEAF_DEPTH,
  pathKey,
  unitDigest,
} from "../../../shared/pmd/leaf-walk.js";

/** The containers the window walks into: every one the pages worker walks (plan L2b). */
export const WINDOW_CONTAINERS: ReadonlySet<string> = CONTAINERS;

const ACCESS: LeafAccess<PmNode> = {
  type: (n) => n.type.name,
  children: (n) => {
    const out: PmNode[] = [];
    n.forEach((c) => {
      if (!c.isText) out.push(c);
    });
    return out;
  },
  empty: (n) => n.childCount === 0,
};

export interface DocLeaf {
  node: PmNode;
  /** The leaf's start (the position before it). */
  pos: number;
  /** Its containers' kinds, outermost first; empty at the top level. */
  context: readonly string[];
  /** The index of the top-level block it is in. */
  top: number;
  /** A container past the depth cap, standing as one leaf (`MAX_LEAF_DEPTH`). */
  capped?: true;
}

/** A top-level leaf's context. */
const TOP: readonly string[] = Object.freeze([]);

/** A container's leaves at positions relative to its own start. */
const nodeMemo = new WeakMap<PmNode, readonly DocLeaf[]>();
const docMemo = new WeakMap<PmNode, readonly DocLeaf[]>();

function leavesOfNode(node: PmNode, containers: ReadonlySet<string>): readonly DocLeaf[] {
  const memo = containers === WINDOW_CONTAINERS;
  let out = memo ? nodeMemo.get(node) : undefined;
  if (out) return out;
  out = leavesOf([node], ACCESS, containers).map((l) => ({
    node: l.node,
    pos: offsetOf(node, l.path.slice(1)),
    context: l.context,
    top: 0,
    ...(l.capped ? { capped: true as const } : {}),
  }));
  if (memo) nodeMemo.set(node, out);
  return out;
}

/** The offset from `node`'s start of the element child reached by `path` (element children only, as `ACCESS`). */
function offsetOf(node: PmNode, path: readonly number[]): number {
  let pos = 0;
  let cur = node;
  for (const k of path) {
    const found = elementChildren(cur)[k];
    if (!found) return pos;
    pos += 1 + found.offset;
    cur = found.child;
  }
  return pos;
}

/**
 * A node's element children with their offsets, worked out once per node: a
 * list's leaves each look up their item here, so a long list costs one pass,
 * not one per leaf (PR 3027 review 2, finding 2).
 */
const childrenMemo = new WeakMap<PmNode, readonly { child: PmNode; offset: number }[]>();
function elementChildren(node: PmNode): readonly { child: PmNode; offset: number }[] {
  let out = childrenMemo.get(node);
  if (out) return out;
  const list: { child: PmNode; offset: number }[] = [];
  node.forEach((child, offset) => {
    if (!child.isText) list.push({ child, offset });
  });
  childrenMemo.set(node, (out = list));
  return out;
}

/**
 * Every leaf of `doc` in document order, worked out once per document; a
 * keystroke walks only the top-level nodes it changed (the rest are memoised).
 * `containers` is for tests: only the window's own set is memoised.
 */
export function docLeaves(
  doc: PmNode,
  containers: ReadonlySet<string> = WINDOW_CONTAINERS,
): readonly DocLeaf[] {
  const memo = containers === WINDOW_CONTAINERS;
  let out = memo ? docMemo.get(doc) : undefined;
  if (out) return out;
  const all: DocLeaf[] = [];
  doc.forEach((node, at, top) => {
    // A block that is its own only leaf (every block, while no container is
    // walked) needs no memo or copy: this runs once per document, a keystroke.
    if (!containers.has(node.type.name)) {
      all.push({ node, pos: at, context: TOP, top });
      return;
    }
    for (const l of leavesOfNode(node, containers)) all.push({ ...l, pos: at + l.pos, top });
  });
  out = all;
  if (memo) docMemo.set(doc, out);
  return out;
}

/** A leaf's unit digest from its text's digest (the server's, `RunBlock.digest`). */
export function leafDigest(textDigest: string, leaf: DocLeaf): string {
  return unitDigest(textDigest, leaf.context);
}

/**
 * Each leaf's laid-out path as a key ("3.0.1"), by leaf index, or null where
 * it has none (`layoutPathsOf`): what a click map's path names it by. A leaf
 * whose inner path is unknown (the answer's `inner` cut or missing, or its
 * container's children not the laid-out ones) gets its top-level block's key
 * instead, so a click on that block still finds it (PR 3027 review 8, finding 1).
 */
export function leafLayoutKeys(
  doc: PmNode,
  top: readonly number[] | null,
  inner: ReadonlyMap<string, readonly string[]>,
): (string | null)[] {
  const nodes: PmNode[] = [];
  doc.forEach((n) => {
    nodes.push(n);
  });
  const laidTop: (number | undefined)[] = [];
  top?.forEach((editor, laid) => {
    laidTop[editor] = laid;
  });
  const leaves = docLeaves(doc);
  return layoutPathsOf(nodes, top, inner, ACCESS, WINDOW_CONTAINERS).map((p, i) => {
    if (p) return pathKey(p);
    const t = laidTop[leaves[i]?.top ?? -1];
    return t === undefined ? null : pathKey([t]);
  });
}

/**
 * The depth of the leaf holding `$pos` (1 for a top-level block), or 0 when
 * `$pos` is in no leaf (between top-level blocks, or between a container's
 * children).
 */
export function leafDepth($pos: ResolvedPos): number {
  for (let d = 1; d <= $pos.depth; d++) {
    // A container at the cap is one leaf, as `leavesOf` walks it (PR 3027
    // review 7, finding 4).
    if (!WINDOW_CONTAINERS.has($pos.node(d).type.name) || d >= MAX_LEAF_DEPTH) return d;
  }
  return 0;
}

/** The leaf holding `$pos`: its start and end, or null (see `leafDepth`). */
export function leafAt($pos: ResolvedPos): { pos: number; end: number; node: PmNode } | null {
  const d = leafDepth($pos);
  return d === 0 ? null : { pos: $pos.before(d), end: $pos.after(d), node: $pos.node(d) };
}

/** The index of the last leaf starting at or before `pos`, or -1. */
export function lastLeafFrom(leaves: readonly DocLeaf[], pos: number): number {
  let lo = 0;
  let hi = leaves.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (leaves[mid].pos <= pos) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

/**
 * The leaf element holding `el`: going down from the editor's root towards
 * `el`, the first element that is not a container's. Null outside the root,
 * or on a container holding no leaf.
 */
export function leafElement(el: Element | null, root: Element): Element | null {
  if (!el || el === root || !root.contains(el)) return null;
  // From the root down, not from the click up: a list inside a table cell is
  // the table's, and the table is the leaf.
  const chain: Element[] = [];
  for (let at: Element | null = el; at && at !== root; at = at.parentElement) chain.push(at);
  for (let i = chain.length - 1; i >= 0; i--) {
    const at = chain[i];
    if (isContainerEl(at)) continue;
    // A decoration widget (a task item's checkbox) is no leaf: the item's own
    // leaf holds the click, as `firstLeafIn` passes it over (PR 3027 review 9,
    // finding 4). Only a widget: a non-editable node view is a leaf of its own
    // (review 10, finding 4).
    const parent = chain[i + 1];
    if (parent && isWidget(at)) return firstLeafIn(parent) ?? at;
    return at;
  }
  return null;
}

/**
 * `leafElement`, or, for a click on a list, item or quote itself (the band
 * between two items), the first leaf in it whose box reaches below `y`
 * (PR 3027 review 15, finding 6).
 */
export function leafElementAt(el: Element | null, root: Element, y: number): Element | null {
  const leaf = leafElement(el, root);
  if (leaf || !el || el === root || !root.contains(el) || !isContainerEl(el)) return leaf;
  for (let l = firstLeafIn(el); l && el.contains(l); l = nextLeafElement(l, root))
    if (l.getBoundingClientRect().bottom > y) return l;
  return null;
}

/**
 * The leaf element after `leaf` in document order: its next sibling, or, at
 * the end of an item or quote, the first leaf of the next one, going up
 * through containers and down into them (PR 3027 review 1, finding 5). A
 * decoration widget (a task item's checkbox) is passed over.
 */
export function nextLeafElement(leaf: Element, root: Element): Element | null {
  for (let at: Element | null = leaf; at && at !== root; at = at.parentElement) {
    for (let next = at.nextElementSibling; next; next = next.nextElementSibling) {
      const first = firstLeafIn(next);
      if (first) return first;
    }
    if (!at.parentElement || !isContainerEl(at.parentElement)) return null;
  }
  return null;
}

function firstLeafIn(el: Element): Element | null {
  if (isWidget(el)) return null;
  if (!isContainerEl(el)) return el;
  for (let c = el.firstElementChild; c; c = c.nextElementSibling) {
    const first = firstLeafIn(c);
    if (first) return first;
  }
  return null;
}

/** A decoration's widget: ProseMirror marks each one with this class. */
function isWidget(el: Element): boolean {
  return el.classList.contains("ProseMirror-widget");
}

function isContainerEl(el: Element): boolean {
  for (const name of WINDOW_CONTAINERS) if (CONTAINER_ELEMENTS[name] === el.tagName) return true;
  return false;
}

/** Whether `doc` nests lists or quotes past the depth cap: the mode refuses it (plan L2b, Round 4). */
export function tooDeep(doc: PmNode): boolean {
  return docLeaves(doc).some((l) => l.capped);
}

/** Whether a textblock or a block atom lies wholly between `from` and `to`. */
export function leafBetween(doc: PmNode, from: number, to: number): boolean {
  let found = false;
  if (from < to)
    doc.nodesBetween(from, to, (node, pos) => {
      if (found) return false;
      const inside = pos >= from && pos + node.nodeSize <= to;
      if (inside && (node.isTextblock || (node.isBlock && node.isAtom))) found = true;
      return !found;
    });
  return found;
}
