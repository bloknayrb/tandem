/**
 * The leaves' ProseMirror view descs (top-level blocks, and list items' and
 * quotes' paragraphs), found in one walk (PR 4.7,
 * plan pr47 R6 and Rev 5 I1). `view.domAtPos` and `view.nodeDOM` each walk
 * the root's children from the first, which for a word rect per word over
 * 2,380 blocks was 3 of a re-layout's 9.7 s. A desc resolves a position
 * inside its own block instead, and tells whether the block's DOM is still
 * the one a length was measured on: its element, node and decorations.
 *
 * These are ProseMirror's internal members (`docView`, `children`, `size`,
 * `domFromPos`, `matchesNode`). Anything missing or of another shape gives
 * null, and the callers fall back to `view.domAtPos` and treat the block as
 * not measured; `tests/client/pmd-page-edit/descs.test.ts` fails if a
 * prosemirror-view update drops one.
 */
import type { Node as PmNode } from "@tiptap/pm/model";
import type { EditorView } from "@tiptap/pm/view";
import { MAX_LEAF_DEPTH } from "../../../shared/pmd/leaf-walk.js";
import type { ModelBlock } from "../../../shared/pmd/page-model.js";
import { WINDOW_CONTAINERS } from "./leaves.js";

/** What a block's desc offers us. */
export interface BlockDesc {
  /** The node's own element (`nodeDOM`, not an outer decoration's wrapper). */
  el: Node;
  node: PmNode;
  /** A position inside the block (its content start is 0) as a DOM point. */
  domFromPos(pos: number, side: number): { node: Node; offset: number };
  /** The block's DOM as it stands: what a kept length is checked against. */
  state: DescState;
  /** Whether the block's DOM is still the one `was` recorded (see `sameDom`). */
  matches(was: DescState): boolean;
}

/** A block's DOM as it was when its lengths were measured. */
export interface DescState {
  el: Node;
  node: PmNode;
  outer: unknown;
  inner: unknown;
}

interface RawDesc {
  node?: PmNode | null;
  size?: number;
  nodeDOM?: Node;
  outerDeco?: unknown;
  innerDeco?: unknown;
  domFromPos?: (pos: number, side: number) => { node: Node; offset: number };
  matchesNode?: (node: PmNode, outer: unknown, inner: unknown) => boolean;
  children?: RawDesc[];
}

/**
 * The leaves' descs by start, found in one walk that allocates
 * nothing per block: a `BlockDesc` is made only for a block asked for (a
 * keystroke's pass asks for few; PR 4.7's bench found a desc object per block
 * costing a fifth of the 8 ms).
 */
export class BlockDescs {
  private readonly made = new Map<number, BlockDesc | null>();
  constructor(
    private readonly starts: readonly number[],
    private readonly raw: readonly RawDesc[],
  ) {}

  private index(pos: number): number {
    let lo = 0;
    let hi = this.starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.starts[mid] < pos) lo = mid + 1;
      else hi = mid;
    }
    return this.starts[lo] === pos ? lo : -1;
  }

  /** The starts of the blocks found, ascending. */
  keys(): readonly number[] {
    return this.starts;
  }

  /** The block's own element, without making its desc. */
  elAt(pos: number): Node | undefined {
    const i = this.index(pos);
    return i < 0 ? undefined : this.raw[i].nodeDOM;
  }

  /**
   * `elAt` for positions asked in ascending order, by one walk forward (a
   * pass asks for every paired block, in document order); a position asked
   * out of order is searched for.
   */
  walker(): (pos: number) => Node | undefined {
    let i = 0;
    return (pos) => {
      while (i < this.starts.length && this.starts[i] < pos) i++;
      return this.starts[i] === pos ? this.raw[i].nodeDOM : this.elAt(pos);
    };
  }

  get(pos: number): BlockDesc | undefined {
    let d = this.made.get(pos);
    if (d === undefined) {
      const i = this.index(pos);
      d = i < 0 ? null : descOf(this.raw[i]);
      this.made.set(pos, d);
    }
    return d ?? undefined;
  }
}

function descOf(d: RawDesc): BlockDesc | null {
  const { node, nodeDOM, domFromPos, matchesNode } = d;
  if (!node || !nodeDOM || typeof domFromPos !== "function" || typeof matchesNode !== "function")
    return null;
  return {
    el: nodeDOM,
    node,
    domFromPos: (p, side) => domFromPos.call(d, p, side),
    state: { el: nodeDOM, node, outer: d.outerDeco, inner: d.innerDeco },
    // The element, then ProseMirror's own test that it would keep it.
    matches: (was) => was.el === nodeDOM && matchesNode.call(d, was.node, was.outer, was.inner),
  };
}

/**
 * Each leaf's desc by its start, in one walk (null if the view has none we
 * can use): a top-level block's, and inside a list or quote each item's
 * paragraph's (the leaves of `docLeaves`), so a new list item leaves the
 * other items' lengths kept (L2b: without them, Enter in a 300-item list
 * measured every item again, 0.68 s).
 */
export function blockDescs(view: EditorView): BlockDescs | null {
  const children = (view as unknown as { docView?: { children?: RawDesc[] } }).docView?.children;
  if (!Array.isArray(children)) return null;
  const starts: number[] = [];
  const raw: RawDesc[] = [];
  return fileDescs(children, view.state.doc, 0, 1, starts, raw)
    ? new BlockDescs(starts, raw)
    : null;
}

/**
 * Files the leaf descs among `children`, the descs of `parent`'s content
 * starting at `pos`, at `depth` (a top-level block's is 1, as `leavesOf`'s
 * path length); false when a desc is of a shape we cannot walk.
 */
function fileDescs(
  children: readonly RawDesc[],
  parent: PmNode,
  pos: number,
  depth: number,
  starts: number[],
  raw: RawDesc[],
): boolean {
  let index = 0;
  for (const d of children) {
    // A widget's desc has no node (and may have no size).
    if (!d.node) continue;
    if (typeof d.size !== "number") return false;
    if (index >= parent.childCount) return false;
    const child = parent.child(index);
    // Only a desc for the node's own child is filed; the start moves by that
    // child's size either way, so a stale desc shifts no later start.
    // ProseMirror keeps a desc for an equal node without updating its
    // reference (`findNodeMatch`), as after a y-sync transaction that builds
    // an equal node anew (y-sync keeps the nodes of unchanged types, so only
    // the changed blocks' nodes are new: see `sameContainers`).
    if ((child === d.node || child.eq(d.node)) && d.nodeDOM) {
      // A container below the depth cap is walked into, as `leavesOf` does;
      // a text node inside one is not a leaf (`ACCESS` walks elements only).
      if (WINDOW_CONTAINERS.has(child.type.name) && depth < MAX_LEAF_DEPTH) {
        // A container's desc shape it can't walk fails closed, as the top
        // level does (PR 3027 review 11, finding 3).
        const inner = d.children;
        if (!Array.isArray(inner) || !fileDescs(inner, child, pos + 1, depth + 1, starts, raw))
          return false;
      } else if (!child.isText) {
        starts.push(pos);
        raw.push(d);
      }
    }
    index++;
    pos += child.nodeSize;
  }
  return true;
}

/**
 * The kept lengths that no longer fit their block's DOM (plan pr47 Rev 4 and
 * 5): each stays only for the same element on every pass, and after a new
 * layout also for the same key and ProseMirror's own test that the element
 * is unchanged (node and decorations): `full` true for every block, or the
 * prefixes kept from the layout before that were not paired at its first
 * pass (checked when they pair again). Within one layout a block's key cannot
 * change: the ids are the layout's. The prefixes returned are measured again
 * from scratch.
 */
export function unkept(
  known: ReadonlyMap<string, { key?: string; dom?: DescState }>,
  paired: readonly { prefix: string; pos: number }[],
  descs: BlockDescs | null,
  keys: ReadonlyMap<string, string> | null,
  full: boolean | ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  const elAt = descs?.walker();
  for (const b of paired) {
    const l = known.get(b.prefix);
    if (!l) continue;
    const relaid = full === true || (full !== false && full.has(b.prefix));
    // Without a desc to compare, kept within one layout (as before PR 4.7),
    // and measured afresh after a new one.
    if (!descs || !elAt || !l.dom) {
      if (relaid) out.push(b.prefix);
    } else if (!(relaid ? stillFits(l, b, descs, keys) : elAt(b.pos) === l.dom.el))
      out.push(b.prefix);
  }
  return out;
}

/**
 * `unkept` for a pass, and what stays unchecked after it: after a new layout,
 * the kept lengths of blocks not paired now (checked in full when they pair
 * again); within one, those still not paired.
 */
export function keptCheck(
  known: ReadonlyMap<string, { key?: string; dom?: DescState }>,
  unchecked: ReadonlySet<string>,
  paired: readonly { prefix: string; pos: number }[],
  live: ReadonlySet<string>,
  descs: BlockDescs | null,
  keys: ReadonlyMap<string, string> | null,
  relaid: boolean,
): { dropped: string[]; unchecked: Set<string> } {
  const dropped = unkept(known, paired, descs, keys, relaid || unchecked);
  const from = relaid ? known.keys() : unchecked;
  return { dropped, unchecked: new Set([...from].filter((p) => !live.has(p))) };
}

/**
 * After a new layout: the same key (a layout keeps a block's ids, so only
 * then can it change) and ProseMirror's own test of the element.
 */
function stillFits(
  l: { key?: string; dom?: DescState },
  b: { prefix: string; pos: number },
  descs: BlockDescs,
  keys: ReadonlyMap<string, string> | null,
): boolean {
  const d = descs.get(b.pos);
  return !!d && !!l.dom && l.key === keys?.get(b.prefix) && d.matches(l.dom);
}

/**
 * A paired block as the pass takes it (`PassBlock`), its desc and key looked
 * up only when the pass asks: it reads or measures few blocks on a keystroke,
 * and an object literal with getters per block cost it 0.4 ms at 75 pages.
 */
export class LazyBlock {
  constructor(
    readonly prefix: string,
    readonly model: ModelBlock,
    readonly pos: number,
    readonly families: readonly string[],
    private readonly descs: BlockDescs | null,
    private readonly keys: ReadonlyMap<string, string>,
  ) {}

  get desc(): BlockDesc | undefined {
    return this.descs?.get(this.pos);
  }

  get key(): string | undefined {
    return this.keys.get(this.prefix);
  }
}
