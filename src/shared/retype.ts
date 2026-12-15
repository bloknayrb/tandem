/**
 * "Exact retype counts" (auto-dismiss on deleted text): an annotation whose
 * whole text an edit removed is NOT gone when the same edit put the identical
 * text back, and a record already dismissed for deleted text comes back when the
 * user retypes it. One predicate for both sides, so the editor and `tandem_edit`
 * cannot judge the same replacement differently.
 *
 * `deleted` is the annotated text as it stood before the edit, `inserted` the
 * text the edit put in its place. The identical text anywhere in `inserted`
 * counts: "The quick fox" replaced by "A quick fox" has not deleted "fox".
 * With `at` (where the annotation sat inside the replaced span), the
 * occurrence nearest `at` is the one returned, so text that recurs in the
 * replacement keeps the annotation on its own copy; the earlier one wins a tie.
 * Returns the offset in `inserted` where the retyped text starts, or `null`.
 *
 * An empty `deleted` never matches: there was no text to put back.
 */
export function findRetypedSpan(deleted: string, inserted: string, at?: number): number | null {
  if (deleted.length === 0) return null;
  let best: number | null = null;
  for (let i = inserted.indexOf(deleted); i !== -1; i = inserted.indexOf(deleted, i + 1)) {
    if (at === undefined) return i;
    if (best === null || Math.abs(i - at) < Math.abs(best - at)) best = i;
  }
  return best;
}
