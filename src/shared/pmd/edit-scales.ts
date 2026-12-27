/**
 * The effective scales (zoom × device pixel ratio) at which each engine's
 * page drawing passed the fidelity check (ADR-063 rule 7): "Edit on pages" is
 * offered only at one of these, and a zoom change into any other scale leaves
 * the mode for the Text view.
 *
 * A copy of each leg's `steps` in `scripts/pmd-fidelity/bounds.json`, which
 * the window cannot read; `tests/shared/pmd-edit-scales.test.ts` fails when
 * the two differ. A leg with no recorded bounds (Chromium, see bounds.json)
 * has no scales, so it is offered nowhere even once its flag is on. Steps
 * are named as bounds.json names them, two decimals (2/3 is 0.67).
 */
import type { PmdPagesEngine } from "./edit-on-pages.js";

const ALL_STEPS = [
  0.5, 0.6, 0.67, 0.7, 0.75, 0.8, 0.9, 1, 1.1, 1.2, 1.25, 1.3, 1.4, 1.5, 1.6, 1.7, 1.75, 1.8, 1.9,
  2,
] as const;

export const PMD_EDIT_SCALES: Readonly<Record<PmdPagesEngine, readonly number[]>> = {
  chromium: [],
  msedge: ALL_STEPS,
  webkit: ALL_STEPS,
};

/**
 * Whether `scale` is one of `engine`'s passing steps. A step named 0.67 is
 * 2/3 (Chromium's 67%), so a scale matches a step when it rounds to it at two
 * decimals and lies within 0.005 of it; anything between steps is unchecked.
 */
export function editScaleChecked(
  engine: PmdPagesEngine,
  scale: number,
  scales: Readonly<Record<PmdPagesEngine, readonly number[]>> = PMD_EDIT_SCALES,
): boolean {
  if (!Number.isFinite(scale)) return false;
  const name = Number(scale.toFixed(2));
  return Math.abs(scale - name) < 0.005 && scales[engine].includes(name);
}
