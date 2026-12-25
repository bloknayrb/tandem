/** What goes into a launcher run file (`run-files.ts`), and how it becomes text. */

/**
 * A run file's content that is not known yet (#2440): `ready` is called once the
 * new file is created and its ACL check has passed, and awaited before the
 * write. It lets the per-file checks overlap the installed-plugin lookup. A
 * class rather than a bare function, so a caller cannot hand a function to
 * something that would serialise it.
 */
export class DeferredRunFileValue {
  constructor(readonly ready: () => Promise<unknown>) {}
}

/** A run file's whole text: what `writeRunFile` writes, and so what
 * {@link runFileReadsBack} expects to find. */
export function runFileText(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}
