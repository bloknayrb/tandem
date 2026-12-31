/**
 * The blocks paired at apply time that no longer are (they flow), as the
 * pass needs them: every one for its colour, and the ones never measured for
 * the flow sheet's fonts. Split out of plugin.ts (PR 4.7).
 */
import type { ModelBlock } from "../../../shared/pmd/page-model.js";
import { ordinalOf } from "./block-ids.js";
import type { PageEditApply } from "./state.js";

/** The runs and families of each block paired at apply time that no longer is. */
function flowingRuns(
  layout: PageEditApply,
  flowing: ReadonlyMap<string, number | null>,
  live: ReadonlySet<string>,
) {
  const out: { prefix: string; runs: ModelBlock["runs"]; families: readonly string[] }[] = [];
  for (const [prefix, pos] of flowing) {
    if (live.has(prefix) || pos === null) continue;
    const ordinal = ordinalOf(layout.applied, prefix);
    if (ordinal === null) continue;
    const model = layout.applied.models.get(ordinal);
    const families = layout.families.get(ordinal);
    if (model && families && families.length === model.runs.length)
      out.push({ prefix, runs: model.runs, families });
  }
  return out;
}

/**
 * Of the blocks paired at apply time that no longer are: every one, for colour
 * (each waits for its next page's drawing, rule 4), and the ones never measured,
 * whose fonts only the flow sheet holds.
 */
export function flowSets(
  layout: PageEditApply,
  flowing: ReadonlyMap<string, number | null>,
  live: ReadonlySet<string>,
  measured: ReadonlyMap<string, unknown>,
) {
  const all = flowingRuns(layout, flowing, live);
  return {
    colour: new Set(all.map((f) => f.prefix)) as ReadonlySet<string>,
    unmeasured: all.filter((f) => !measured.has(f.prefix)),
  };
}
