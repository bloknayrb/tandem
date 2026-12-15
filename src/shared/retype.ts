/**
 * "Exact retype counts" (auto-dismiss on deleted text): an annotation whose
 * whole text an edit removed is NOT gone when the same edit put the identical
 * text back, and a record already dismissed for deleted text comes back when the
 * user retypes it. One predicate for both sides, so the editor and `tandem_edit`
 * cannot judge the same replacement differently.
 *
 * `deleted` is the annotated text as it stood before the edit, `inserted` the
 * text the edit put in its place. With `at` (the annotation's offset inside the
 * replaced span, which `tandem_edit` knows exactly), the text must reappear at
 * that offset; without it (an editor transaction, whose replaced span need not
 * line up with the annotation), the first occurrence counts. Returns the offset
 * in `inserted` where the retyped text starts, or `null`.
 *
 * An empty `deleted` never matches: there was no text to put back.
 */
export function findRetypedSpan(deleted: string, inserted: string, at?: number): number | null {
  if (deleted.length === 0) return null;
  if (at !== undefined) {
    return inserted.slice(at, at + deleted.length) === deleted ? at : null;
  }
  const i = inserted.indexOf(deleted);
  return i === -1 ? null : i;
}
