const WORD_CHAR = /[\p{L}\p{N}\p{M}_]/u;

/**
 * Whether the copy of `text` at `i` in `inside` is a whole word there: a copy
 * inside a longer word ("art" in "Start") is not the text put back. An edge of
 * `text` that is not itself a word character needs no boundary.
 */
function onWordBoundaries(text: string, inside: string, i: number): boolean {
  const before = inside[i - 1];
  const after = inside[i + text.length];
  const startsWord = WORD_CHAR.test(text[0] ?? "");
  const endsWord = WORD_CHAR.test(text[text.length - 1] ?? "");
  if (startsWord && before !== undefined && WORD_CHAR.test(before)) return false;
  if (endsWord && after !== undefined && WORD_CHAR.test(after)) return false;
  return true;
}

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
 * A copy inside a longer word does not count ("art" in "Start"): only one
 * standing on word boundaries is the text put back.
 *
 * An empty `deleted` never matches: there was no text to put back.
 */
export function findRetypedSpan(deleted: string, inserted: string, at?: number): number | null {
  if (deleted.length === 0) return null;
  let best: number | null = null;
  for (let i = inserted.indexOf(deleted); i !== -1; i = inserted.indexOf(deleted, i + 1)) {
    if (!onWordBoundaries(deleted, inserted, i)) continue;
    if (at === undefined) return i;
    if (best === null || Math.abs(i - at) < Math.abs(best - at)) best = i;
  }
  return best;
}
