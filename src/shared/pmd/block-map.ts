/**
 * Which editor block each laid-out top-level block is (pages tab, ADR-063
 * rule 3): the window's click mapping and the worker's run matcher both use
 * it. The editor may hold empty paragraphs the layout lacks (a save writes
 * none), so when the blocks don't line up one for one they are matched with
 * those left out.
 */

/** An editor top-level block as far as the mapping needs it. */
export interface TopBlock {
  /** The editor's node name (`paragraph`, `heading`, `bulletList`, ...). */
  type: string;
  /** Holds no text and no inline node. */
  empty: boolean;
}

function sameKinds(top: readonly TopBlock[], at: readonly number[], kinds: readonly string[]) {
  if (at.length !== kinds.length) return false;
  return kinds.every((k, i) => k === "?" || top[at[i]].type === k);
}

/**
 * Each laid-out top-level block's index among `top`, or null when the
 * editor's blocks are no longer the ones the pages were laid out from.
 * `kinds` are the laid-out body's kinds, "?" matching any.
 */
export function topBlockMap(top: readonly TopBlock[], kinds: readonly string[]): number[] | null {
  const all = top.map((_, i) => i);
  if (sameKinds(top, all, kinds)) return all;
  const kept = all.filter((i) => !(top[i].type === "paragraph" && top[i].empty));
  return kept.length < all.length && sameKinds(top, kept, kinds) ? kept : null;
}
