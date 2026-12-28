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
import type { PairedBlock } from "./layout-decorations.js";

/**
 * Each top-level block's start with the state its decorations come from:
 * `p<prefix>` paired, `f<prefix>` flowing, `c` collapsed, "" none, joined
 * when several apply (`layoutSpecs` emits each).
 */
export function blockKeys(
  doc: PmNode,
  paired: readonly PairedBlock[],
  flowing: ReadonlyMap<string, number | null>,
  collapsed: readonly (number | null)[],
): Map<number, string> {
  const out = new Map<number, string>();
  doc.forEach((_node, pos) => out.set(pos, ""));
  const add = (pos: number | null, key: string) => {
    if (pos === null) return;
    const was = out.get(pos);
    if (was !== undefined) out.set(pos, was + key);
  };
  const placed = new Set<string>();
  for (const b of paired) {
    placed.add(b.prefix);
    add(b.pos, `p${b.prefix};`);
  }
  for (const [prefix, pos] of flowing) if (!placed.has(prefix)) add(pos, `f${prefix};`);
  for (const pos of collapsed) add(pos, "c;");
  return out;
}

/**
 * The ranges, in the final document, that `through` changed: each map
 * range's new extent carried through the later maps (start leaning back, end
 * forward); a step whose map is empty (a mark or attribute step) gives its
 * own `from`/`to` or `pos`, carried the same way. `steps` is null when the
 * maps are not a transaction's own (a y-sync transaction's block map).
 */
export function touchedRanges(through: Mapping, steps: readonly Step[] | null): [number, number][] {
  const out: [number, number][] = [];
  const maps = through.maps;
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
 * The starts of the blocks of `doc` whose decorations must be built again:
 * touched by a range, or not the image of exactly one old block with the
 * same key (`blockKeys` of the old and new state).
 */
export function changedStarts(
  doc: PmNode,
  through: Mapping,
  ranges: readonly [number, number][],
  oldKeys: ReadonlyMap<number, string>,
  newKeys: ReadonlyMap<number, string>,
): Set<number> {
  const from = new Map<number, string | null>();
  for (const [pos, key] of oldKeys) {
    const r = through.mapResult(pos, 1);
    if (r.deleted) continue;
    // Two old blocks reaching one start: neither is "the one it maps from".
    from.set(r.pos, from.has(r.pos) ? null : key);
  }
  const out = new Set<number>();
  doc.forEach((node, pos) => {
    const end = pos + node.nodeSize;
    const was = from.get(pos);
    if (was === undefined || was === null || was !== newKeys.get(pos)) out.add(pos);
    else if (ranges.some(([a, b]) => pos <= b && end >= a)) out.add(pos);
  });
  return out;
}
