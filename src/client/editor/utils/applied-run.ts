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

/**
 * As `ranChange`, but throws when it is false: `RefusedChange` when the document
 * did not change, a plain error when a command failed after an earlier one in
 * the chain had already changed it.
 */
export function runChange(editor: { state: { doc: unknown } }, run: () => boolean): void {
  const before = editor.state.doc;
  const ran = run();
  if (editor.state.doc === before) throw new RefusedChange();
  if (!ran) throw new Error("part of the edit failed");
}
