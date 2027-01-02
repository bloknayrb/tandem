/**
 * The leaves of a document as page editing pairs them (lists-and-quotes plan,
 * project files pmd-render/lists-quotes/plan.md, Rev 2 S5 and Rev 3): a leaf
 * is a block whose ancestors are all containers (lists, list items, quotes).
 * A top-level paragraph is a leaf with no containers, so a document without
 * lists has exactly its top-level blocks as leaves.
 *
 * The pages worker walks the server's Y.Doc with this module and the window
 * walks its ProseMirror document, so everything both sides must agree on
 * lives here once: the container set, the depth cap, what "empty" means, the
 * mapping of a container's children to the layout's, a leaf's context and its
 * unit digest, and how copies are counted. No yjs or ProseMirror import: each
 * side adapts its nodes to `LeafAccess`.
 */

import { digestOf } from "./block-digest.js";
import { type TopBlock, topBlockMap } from "./block-map.js";
import { CONTAINER_ELEMENTS } from "./containers.js";

/** The editor node kinds a leaf may sit in. */
export const CONTAINERS: ReadonlySet<string> = new Set(Object.keys(CONTAINER_ELEMENTS));

/**
 * The deepest path walked (a list and its item each count one level, as the
 * .pmd parser's `MAX_DEPTH` counts them). A container at this depth is not
 * walked into: it stands as one leaf, which carries no text.
 */
export const MAX_LEAF_DEPTH = 32;

/** How a side reads its nodes: the kind, the element children, and emptiness. */
export interface LeafAccess<N> {
  type(node: N): string;
  /** The node's element children in order (text directly under a container is skipped). */
  children(node: N): readonly N[];
  /** Holds no text and no inline node (what a save drops). */
  empty(node: N): boolean;
}

export interface Leaf<N> {
  node: N;
  /** Indexes from the document's top level down to the leaf, in the editor's tree. */
  path: number[];
  /** The kinds of the leaf's containers, outermost first; empty at the top level. */
  context: string[];
  /** A container left unwalked at the depth cap: it stands as a leaf with no text. */
  capped: boolean;
}

/**
 * Every leaf under `top`, in document order. `containers` is the set walked
 * into: the window walks none until lists and quotes are placed on its pages
 * (plan L2a), so its leaves are then its top-level blocks.
 */
export function leavesOf<N>(
  top: readonly N[],
  access: LeafAccess<N>,
  containers: ReadonlySet<string> = CONTAINERS,
): Leaf<N>[] {
  const out: Leaf<N>[] = [];
  const visit = (nodes: readonly N[], path: number[], context: string[]) => {
    nodes.forEach((node, i) => {
      const at = [...path, i];
      const type = access.type(node);
      if (!containers.has(type)) {
        out.push({ node, path: at, context, capped: false });
        return;
      }
      if (at.length >= MAX_LEAF_DEPTH) {
        out.push({ node, path: at, context, capped: true });
        return;
      }
      visit(access.children(node), at, [...context, type]);
    });
  };
  visit(top, [], []);
  return out;
}

/**
 * A leaf's identity: its text's digest and its containers' kinds (Rev 2 S7).
 * No indexes, so an item added above does not change the ones below; a leaf
 * moved to another depth or kind of container gets a new one. At the top level
 * it is the text digest itself.
 */
export function unitDigest(textDigest: string, context: readonly string[]): string {
  return context.length === 0 ? textDigest : digestOf(JSON.stringify([textDigest, context]));
}

/**
 * Each leaf's index among `digests` (null: not a candidate) grouped by digest,
 * in document order: a layout's `copies` and `copy` are counted over these.
 */
export function copiesOf(digests: readonly (string | null)[]): Map<string, number[]> {
  const out = new Map<string, number[]>();
  digests.forEach((d, i) => {
    if (d === null) return;
    const same = out.get(d);
    if (same) same.push(i);
    else out.set(d, [i]);
  });
  return out;
}

/**
 * Each laid-out child's index among an editor container's (or the document's)
 * children, or null when they are not the ones laid out: `topBlockMap`'s rule
 * at every level, so an empty paragraph the save drops (Enter at a quote's
 * end) may be missing from the layout.
 */
export function childMap<N>(
  children: readonly N[],
  access: LeafAccess<N>,
  kinds: readonly string[],
): number[] | null {
  const top: TopBlock[] = children.map((c) => ({ type: access.type(c), empty: access.empty(c) }));
  return topBlockMap(top, kinds);
}

/** A container's path as a key (`"3.0.1"`), as the layout's nested kinds are keyed. */
export const pathKey = (path: readonly number[]): string => path.join(".");

/**
 * The editor path of the laid-out block at `layoutPath`, or null when any
 * container on the way is not the one laid out. `nested` holds each laid-out
 * container's child kinds by its layout path key; `top` maps the top level;
 * `memo`, shared over one document's calls, keeps each container's map.
 */
export function editorPath<N>(
  layoutPath: readonly number[],
  topNodes: readonly N[],
  top: readonly number[],
  nested: ReadonlyMap<string, readonly string[]>,
  access: LeafAccess<N>,
  memo: Map<string, number[] | null> = new Map(),
): { path: number[]; node: N } | null {
  const first = top[layoutPath[0]];
  if (first === undefined) return null;
  let node = topNodes[first];
  const path = [first];
  for (let d = 1; d < layoutPath.length; d++) {
    if (!CONTAINERS.has(access.type(node))) return null;
    const key = pathKey(layoutPath.slice(0, d));
    const kinds = nested.get(key);
    if (!kinds) return null;
    const kids = access.children(node);
    // One container's map serves all its leaves (a 300-item list is one map, not 300).
    let map = memo.get(key);
    if (map === undefined) memo.set(key, (map = childMap(kids, access, kinds)));
    const at = map?.[layoutPath[d]];
    if (at === undefined) return null;
    node = kids[at];
    path.push(at);
  }
  return { path, node };
}

/**
 * Each leaf's laid-out path, in `leavesOf`'s order (one entry per leaf, a
 * capped one included), or null where it has none: a container on the way
 * whose children are not the ones laid out (fail closed, as `editorPath`),
 * or a leaf the layout doesn't hold (an empty paragraph the save drops).
 * The inverse of `editorPath`, for the window's collapsed leaves and pages.
 * `top` is `topBlockMap`'s answer for the top level (null: nothing maps).
 */
export function layoutPathsOf<N>(
  topNodes: readonly N[],
  top: readonly number[] | null,
  nested: ReadonlyMap<string, readonly string[]>,
  access: LeafAccess<N>,
  containers: ReadonlySet<string> = CONTAINERS,
): (number[] | null)[] {
  const out: (number[] | null)[] = [];
  const visit = (
    nodes: readonly N[],
    at: readonly number[],
    laid: (number | undefined)[],
    from: number[] | null,
  ) => {
    nodes.forEach((node, i) => {
      const depth = at.length + 1;
      const j = laid[i];
      const path = from && j !== undefined ? [...from, j] : null;
      if (!containers.has(access.type(node)) || depth >= MAX_LEAF_DEPTH) {
        out.push(path);
        return;
      }
      const kids = access.children(node);
      const kinds = path ? nested.get(pathKey(path)) : undefined;
      const map = kinds ? childMap(kids, access, kinds) : null;
      visit(kids, [...at, i], inverse(map, kids.length), map ? path : null);
    });
  };
  visit(topNodes, [], inverse(top, topNodes.length), top ? [] : null);
  return out;
}

/** `map` (laid-out index to editor index) turned round, by editor index. */
function inverse(map: readonly number[] | null, length: number): (number | undefined)[] {
  const out: (number | undefined)[] = new Array(length);
  map?.forEach((editor, laid) => {
    out[editor] = laid;
  });
  return out;
}
