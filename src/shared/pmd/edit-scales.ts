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
 * ADR-063's start and baseline bound (`startPt` in bounds.json, held equal by
 * the same test): a pass that leaves any word or baseline of the page further
 * than this from the record ends the mode, as the check fails such a step.
 */
export const PMD_EDIT_START_PT = 0.1;

/**
 * Whether `scale` is one of `engine`'s passing steps, the very scale the check
 * ran (within float noise): the step named 0.67 is 2/3 (Chromium's 67%), every
 * other step is its own value. A scale between steps, even 1.004, is unchecked.
 */
export function editScaleChecked(
  engine: PmdPagesEngine,
  scale: number,
  scales: Readonly<Record<PmdPagesEngine, readonly number[]>> = PMD_EDIT_SCALES,
): boolean {
  // Refuses what it does not know, even past the type: an engine name from a
  // reply or a user agent may reach here under a cast.
  if (!Number.isFinite(scale) || !Object.hasOwn(scales, engine)) return false;
  const name = Number(scale.toFixed(2));
  const exact = name === 0.67 ? 2 / 3 : name;
  return Math.abs(scale - exact) < 1e-6 && scales[engine].includes(name);
}
