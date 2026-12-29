/**
 * Each paired block's class prefix (PR 4.7, plan pr47 Rev 2 R1 and R2): one
 * per block occurrence, the same across layouts for a block whose x-lengths
 * cannot have changed, so a re-layout changes no class in the DOM and keeps
 * what it measured (`plugin.ts` checks the element too, Rev 5).
 *
 * A block's x key is everything its x-lengths and decorations depend on: its
 * digest, its runs (family, size, features, `lang`; never the per-layout face
 * index or the colour) and each line's words (from, to, run, record x), but
 * not the page or the baseline. The prefix is `pmd-pe-x<N>`, N drawn from a
 * counter that only grows while the page lives, so a number is never given
 * to another block's key, even after the mode ends and starts again.
 */
import type { ModelBlock } from "../../../shared/pmd/page-model.js";

/** What a layout's ids are made from (`AppliedLayout`'s fields). */
export interface IdSource {
  blocks: readonly { ordinal: number; digest: string }[];
  models: ReadonlyMap<number, ModelBlock | null>;
}

/** A layout's prefixes, and each prefix's x key. */
export interface BlockIds {
  byOrdinal: ReadonlyMap<number, string>;
  ordinals: ReadonlyMap<string, number>;
  /** Prefix → its block's x key, for the view's kept lengths. */
  keys: ReadonlyMap<string, string>;
}

let counter = 0;

/** Test only: the counter's next number (it never goes back). */
export function nextIdNumber(): number {
  return counter;
}

/** A block's x key: exact, never a hash of its fields. */
export function xKey(
  digest: string,
  model: ModelBlock,
  families: readonly string[] | undefined,
): string {
  return JSON.stringify([
    digest,
    model.runs.map((r, i) => [families?.[i] ?? "", r.size, r.features, r.lang]),
    model.lines.map((l) => l.words.map((w) => [w.from, w.to, w.run, w.x])),
    model.length,
    model.drawn,
    model.breaks,
    model.text,
  ]);
}

/**
 * The prefixes of a layout's drawable blocks. A block takes the prefix of
 * the block the previous layout paired at the same start in the same
 * document, when that one had the same x key; any other takes the next
 * number. So copies of one paragraph keep their own prefixes when another
 * copy is edited, and a copy moved elsewhere is a new block (the view checks
 * the element too). Pure but for the counter, and `old` is never changed.
 */
export function assignIds(
  layout: IdSource,
  families: ReadonlyMap<number, readonly string[]> | null,
  /** This layout's pairing: answer ordinal → block start. */
  starts: ReadonlyMap<number, number> = new Map(),
  /** The previous layout's ids, and its pairing over the same document. */
  old: { ids: BlockIds; starts: ReadonlyMap<number, number> } | null = null,
): BlockIds {
  const byOrdinal = new Map<number, string>();
  const ordinals = new Map<string, number>();
  const keys = new Map<string, string>();
  const oldAt = new Map<number, string>();
  if (old)
    for (const [ordinal, pos] of old.starts) {
      const p = old.ids.byOrdinal.get(ordinal);
      if (p) oldAt.set(pos, p);
    }
  for (const b of [...layout.blocks].sort((a, z) => a.ordinal - z.ordinal)) {
    const model = layout.models.get(b.ordinal);
    if (!model) continue;
    const key = xKey(b.digest, model, families?.get(b.ordinal));
    const pos = starts.get(b.ordinal);
    const was = pos === undefined ? undefined : oldAt.get(pos);
    const reuse = was !== undefined && old?.ids.keys.get(was) === key && !ordinals.has(was);
    const prefix = reuse ? was : `pmd-pe-x${counter++}`;
    byOrdinal.set(b.ordinal, prefix);
    ordinals.set(prefix, b.ordinal);
    keys.set(prefix, key);
  }
  return { byOrdinal, ordinals, keys };
}

const fresh = new WeakMap<IdSource, BlockIds>();

/** A layout's ids: its own (applied through the state), else made once for it. */
export function idsOf(layout: IdSource & { ids?: BlockIds }): BlockIds {
  if (layout.ids) return layout.ids;
  let ids = fresh.get(layout);
  if (!ids) fresh.set(layout, (ids = assignIds(layout, null)));
  return ids;
}

/** The prefix of an answer block, or null when it has no drawable model. */
export function prefixOf(layout: IdSource & { ids?: BlockIds }, ordinal: number): string | null {
  return idsOf(layout).byOrdinal.get(ordinal) ?? null;
}

/** The answer ordinal a prefix names in `layout`, or null. */
export function ordinalOf(layout: IdSource & { ids?: BlockIds }, prefix: string): number | null {
  return idsOf(layout).ordinals.get(prefix) ?? null;
}
