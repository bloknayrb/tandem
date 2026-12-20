/**
 * Runs a Tiptap chain and says whether it changed the document. A chain whose
 * transaction a plugin's `filterTransaction` refused (raw-join-guard.ts) still
 * returns true from `run()`, so a caller that records an outcome (a suggestion
 * marked accepted, a revert marked done) asks this instead.
 */
export function ranChange(editor: { state: { doc: unknown } }, run: () => boolean): boolean {
  const before = editor.state.doc;
  return run() && editor.state.doc !== before;
}

/** Thrown by `runChange`: a permanent refusal, not a moment to try again. */
export class RefusedChange extends Error {
  constructor() {
    super("the edit was refused");
  }
}

/** As `ranChange`, but throws `RefusedChange` when the document did not change. */
export function runChange(editor: { state: { doc: unknown } }, run: () => boolean): void {
  if (!ranChange(editor, run)) throw new RefusedChange();
}
