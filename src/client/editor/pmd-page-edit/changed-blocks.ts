/**
 * Which top-level blocks a transaction can have changed the decorations of
 * (PR 4.5): only those are built again, the rest of the set is mapped.
 *
 * Nothing here relies on node identity: y-tiptap rebuilds every top-level
 * node as a new object on each y-sync transaction (undo, Claude's edits).
 * A block counts as changed when a step's range touches it, inclusive at both
 * ends (Enter at a block's start moves its line-0 widgets into the new empty
 * block; a join brings the joined block's decorations in), or when its state
 * (paired under which prefix, flowing, collapsed) differs from the one block
 * it maps from, or when no one block maps to it. Pairing is global (copy
 * counts, the rising subsequence), so a block no step touched can stop
 * pairing or pair under another prefix; the state comparison catches that.
 */

import type { Node as PmNode } from "@tiptap/pm/model";
import type { Mapping, Step } from "@tiptap/pm/transform";
import { type AppliedLayout, leadOf, type PairedBlock } from "./layout-decorations.js";
import { docLeaves } from "./leaves.js";
import { kindOf } from "./page-sheet.js";

/** A top-level block's decoration state and the pages it lies on. */
export interface BlockKey {
  /**
   * `p<prefix>;` paired, `f<prefix>;` flowing, `c;` collapsed, joined when
   * several apply (`layoutSpecs` emits each); a free block `r<key>;`, the
   * key of the drawn block whose column it takes, then `k;` when it is of
   * that block's kind (`kindOf`), or "" with none before it.
   */
  key: string;
  /**
   * A paired block's lines' pages; any other block's, the page it sits on in
   * flow: the last page of the paired block before it, or the first page of
   * the one after when none comes before (as `disturbersOf` places it).
   */
  pages: readonly number[];
}

/** Each leaf's (`leaves.ts`) start with its decoration state and pages. */
export function blockKeys(
  doc: PmNode,
  paired: readonly PairedBlock[],
  flowing: ReadonlyMap<string, number | null>,
  collapsed: readonly (number | null)[],
  applied: AppliedLayout,
): Map<number, BlockKey> {
  const keys = new Map<number, string>();
  const kinds = new Map<number, string>();
  for (const { pos, node } of docLeaves(doc)) {
    keys.set(pos, "");
    kinds.set(pos, kindOf(node));
  }
  const add = (pos: number | null, key: string) => {
    if (pos === null) return;
    const was = keys.get(pos);
    if (was !== undefined) keys.set(pos, was + key);
  };
  const placed = new Set<string>();
  const pairedAt = new Map<number, PairedBlock>();
  for (const b of paired) {
    placed.add(b.prefix);
    pairedAt.set(b.pos, b);
    add(b.pos, `p${b.prefix};`);
  }
  for (const [prefix, pos] of flowing) if (!placed.has(prefix)) add(pos, `f${prefix};`);
  for (const pos of collapsed) add(pos, "c;");
  keyColumns(keys, kinds, unledStarts(flowing, placed, applied));
  const out = new Map<number, BlockKey>();
  const pending: number[] = [];
  let last: number | null = null;
  for (const [pos, key] of keys) {
    const b = pairedAt.get(pos);
    if (b) {
      const pages = pagesOf(b.model);
      for (const at of pending.splice(0))
        out.set(at, { key: keys.get(at) ?? "", pages: [pages[0]] });
      out.set(pos, { key, pages });
      last = pages[pages.length - 1];
    } else if (last === null) pending.push(pos);
    else out.set(pos, { key, pages: [last] });
  }
  for (const at of pending) out.set(at, { key: keys.get(at) ?? "", pages: [0] });
  return out;
}

/**
 * The starts of flowing blocks none of whose prefixes places them (`leadOf`
 * null): `layoutSpecs` takes no column from them, and may build them free
 * with the one before.
 */
function unledStarts(
  flowing: ReadonlyMap<string, number | null>,
  placed: ReadonlySet<string>,
  applied: AppliedLayout,
): Set<number> {
  const flowsAt = new Map<number, string[]>();
  for (const [prefix, pos] of flowing)
    if (!placed.has(prefix) && pos !== null)
      flowsAt.set(pos, [...(flowsAt.get(pos) ?? []), prefix]);
  const out = new Set<number>();
  for (const [pos, prefixes] of flowsAt) if (leadOf(applied, prefixes) === null) out.add(pos);
  return out;
}

/**
 * A free block's column comes from the drawn block before it (`layoutSpecs`):
 * its key names that block's, so it is built again when that one changes.
 */
function keyColumns(
  keys: Map<number, string>,
  kinds: ReadonlyMap<number, string>,
  unled: ReadonlySet<number>,
): void {
  let source = "";
  let kind = "";
  for (const [pos, key] of keys) {
    const paired = key.startsWith("p");
    // Whether it is of that block's kind too: it takes the face only then (`textClass`).
    const column = source === "" ? "" : `r${source};${kinds.get(pos) === kind ? "k;" : ""}`;
    if (key === "") keys.set(pos, column);
    // Keyed by the column before too, since it may be built free with it.
    else if (!paired && unled.has(pos)) keys.set(pos, key + column);
    // Paired wins over a stale collapsed start, as in `layoutSpecs`.
    else if (paired || !key.includes("c;")) {
      source = key;
      kind = kinds.get(pos) ?? "";
    }
  }
}

/** A model's lines' pages, in order, once per model (models never change). */
const pagesMemo = new WeakMap<PairedBlock["model"], readonly number[]>();
function pagesOf(model: PairedBlock["model"]): readonly number[] {
  let pages = pagesMemo.get(model);
  if (!pages) pagesMemo.set(model, (pages = [...new Set(model.lines.map((l) => l.page))]));
  return pages;
}

/**
 * The ranges, in the final document, that `through` changed: each map
 * range's new extent carried through the later maps (start leaning back, end
 * forward); a step whose map is empty (a mark or attribute step) gives its
 * own `from`/`to` or `pos`, carried the same way. `steps` is null when the
 * maps are not a transaction's own (a y-sync transaction's block map).
 */
export function touchedRanges(through: Mapping, steps: readonly Step[] | null): [number, number][] {
  const maps = through.maps;
  if (maps.length > MANY_STEPS) {
    const span = spanOf(through, steps);
    return span ? [span] : [];
  }
  const out: [number, number][] = [];
  for (let i = 0; i < maps.length; i++) {
    const later = through.slice(i + 1);
    let any = false;
    maps[i].forEach((_oldStart, _oldEnd, newStart, newEnd) => {
      any = true;
      out.push([later.map(newStart, -1), later.map(newEnd, 1)]);
    });
    if (any || !steps) continue;
    const step = steps[i] as unknown as { from?: number; to?: number; pos?: number };
    const from = step.from ?? step.pos;
    if (from === undefined) continue;
    const to = step.to ?? from + 1;
    out.push([later.map(from, -1), later.map(to, 1)]);
  }
  return out;
}

/**
 * Past this many steps (a replace-all, a command over every block), one span
 * from the first touched position to the last stands for every range, built
 * in one pass: mapping each range through every later map is quadratic.
 */
export const MANY_STEPS = 64;

function spanOf(through: Mapping, steps: readonly Step[] | null): [number, number] | null {
  let span: [number, number] | null = null;
  through.maps.forEach((map, i) => {
    if (span) span = [map.map(span[0], -1), map.map(span[1], 1)];
    const add = (a: number, b: number) => {
      span = span ? [Math.min(span[0], a), Math.max(span[1], b)] : [a, b];
    };
    let any = false;
    map.forEach((_os, _oe, newStart, newEnd) => {
      any = true;
      add(newStart, newEnd);
    });
    const step =
      any || !steps
        ? undefined
        : (steps[i] as unknown as { from?: number; to?: number; pos?: number });
    const from = step?.from ?? step?.pos;
    if (from !== undefined) add(from, step?.to ?? from + 1);
  });
  return span;
}

/** What an edit changed: the blocks to build again, and the pages their lines may move on. */
export interface Changed {
  starts: Set<number>;
  pages: Set<number>;
}

/**
 * The starts of the blocks of `doc` whose decorations must be built again:
 * touched by a range, or not the image of exactly one old block with the
 * same key (`blockKeys` of the old and new state); and every page such a
 * block lies on, before or after, or an old block that went lay on.
 */
export function changedStarts(
  doc: PmNode,
  through: Mapping,
  ranges: readonly [number, number][],
  oldKeys: ReadonlyMap<number, BlockKey>,
  newKeys: ReadonlyMap<number, BlockKey>,
): Changed {
  const pages = new Set<number>();
  const addPages = (k: BlockKey | undefined | null) => {
    for (const p of k?.pages ?? []) pages.add(p);
  };
  const from = new Map<number, BlockKey | null>();
  for (const [pos, key] of oldKeys) {
    const r = through.mapResult(pos, 1);
    if (r.deleted) {
      addPages(key);
      continue;
    }
    // Two old blocks reaching one start: neither is "the one it maps from".
    const was = from.get(r.pos);
    if (was !== undefined) {
      addPages(was);
      addPages(key);
    }
    from.set(r.pos, was !== undefined ? null : key);
  }
  const starts = new Set<number>();
  for (const { node, pos } of docLeaves(doc)) {
    const end = pos + node.nodeSize;
    const was = from.get(pos);
    const now = newKeys.get(pos);
    if (
      !was ||
      was.key !== now?.key ||
      was.pages.join() !== now.pages.join() ||
      ranges.some(([a, b]) => pos <= b && end >= a)
    ) {
      starts.add(pos);
      addPages(was);
      addPages(now);
    }
  }
  return { starts, pages };
}

/**
 * The pages each state's edit changed, kept for the view: it may see several
 * states at once (an appended transaction, a dispatch inside a dispatch), and
 * asks for every page changed since the state it last passed. One per applied
 * layout; `null` pages: every page (a full build).
 */
export class ChangeLog {
  private entries: { gen: number; pages: ReadonlySet<number> | null }[] = [];
  /** Entries at or below this generation were dropped: asking from before it gets "all". */
  private floor = 0;

  add(gen: number, pages: ReadonlySet<number> | null): void {
    this.entries.push({ gen, pages });
    if (this.entries.length > 256) this.floor = this.entries.splice(0, 128).at(-1)?.gen ?? 0;
  }

  /** Every page changed after generation `gen`, or null for all of them. */
  since(gen: number): Set<number> | null {
    if (gen < this.floor) return null;
    const out = new Set<number>();
    for (const e of this.entries) {
      if (e.gen <= gen) continue;
      if (!e.pages) return null;
      for (const p of e.pages) out.add(p);
    }
    return out;
  }
}
