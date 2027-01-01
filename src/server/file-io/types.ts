import type * as Y from "yjs";
import type { MarkdownRoot } from "./markdown.js";

/**
 * Issue surfaced during `FormatAdapter.parse` or `apply` — a partial-load
 * signal that lets the caller decide whether to surface a user-visible
 * notification (ADR-036). Adapters push issues into `Prepared.issues`
 * (from `parse`) or into the return value of `apply` rather than swallowing
 * failures inside their own catch.
 */
export type LoadIssue = { message: string };

/**
 * Async-parsed source content, ready to `apply` into a Y.Doc inside the
 * caller's transact. Discriminator is `format`. The async parse + sync apply
 * split keeps the apply step inside one atomic Y.Doc transact (#609 large-
 * doc client freeze).
 *
 * Three adapters exist: `md`, `pmd`, and a plaintext fallback. The `other`
 * arm collapses txt + html + any future plaintext-routed format.
 */
export type Prepared =
  | {
      format: "md";
      content: string;
      /**
       * The parse of `content` (LF-normalized, BOM stripped), made in `parse` and
       * off the main thread for a large file (#2610). `null` when the block
       * count alone already puts the document over the sync-state limit: the
       * parse is skipped, `assertPreparedFits` refuses it, and `apply` throws
       * rather than parse on the main thread.
       */
      tree: MarkdownRoot | null;
      /**
       * Always empty from `parse` — the md adapter's only warning today is the
       * `[[wikilink]]` notice (#1753), which is raised from `apply` because
       * only `ApplyContext` carries the file name to put in the message.
       */
      issues: LoadIssue[];
    }
  | {
      format: "other";
      content: string;
      issues: LoadIssue[];
    }
  | {
      /**
       * A Portable Markdown file's body, read in the worker (`pmd-adapter.ts`).
       * Only the body is here: the file's other sections never enter the doc.
       */
      format: "pmd";
      tree: MarkdownRoot;
      issues: LoadIssue[];
      /** Whether Tandem refuses to save into this file (BOM, CR or a bad end). */
      unsafe: boolean;
      /** Whether the file holds hidden text (SPEC 4): characters no page shows. */
      hidden: boolean;
      /** Whether some of it is nested deeper than the reader goes, and so read as text. */
      tooDeep: boolean;
    };

/**
 * Format-specific content adapter (ADR-036).
 *
 * Two-phase load:
 *   1. `parse(content)` — async, NO doc dependency. Decodes bytes via
 *      format-specific helpers; parse-time failures land as `LoadIssue`
 *      entries rather than throwing.
 *   2. `apply(doc, prepared)` — SYNC; runs inside the caller's transact so
 *      the populate is one atomic Y.Doc update (#609). Returns additional
 *      `LoadIssue[]` for apply-time problems.
 *
 * **An adapter's methods say what it CAN do, not what policy ALLOWS.** The
 * presence of `save` is not permission: `.html` routes to `plaintextAdapter`
 * and so has a perfectly good `save`, while `saveDocumentToDisk` still refuses
 * it, because `.html` is in no saveable set (#1798). Ask
 * `SAVEABLE_FORMATS`/`canSaveToDisk` whether a format may be written; ask the
 * adapter only how.
 */
/**
 * Optional apply-time context. Adapters that need source metadata (e.g. the
 * md adapter names the file in its wikilink notice) read it here.
 */
export interface ApplyContext {
  fileName?: string;
}

export interface FormatAdapter {
  /** Async pre-parse — no doc dependency. */
  parse(content: string | Buffer): Promise<Prepared>;

  /**
   * Sync apply — must be called inside the caller's origin-tagged transact.
   * Returns `LoadIssue`s discovered during apply; combine with
   * `prepared.issues` for the full set.
   */
  apply(doc: Y.Doc, prepared: Prepared, ctx?: ApplyContext): LoadIssue[];

  /**
   * Serialize a Y.Doc back to text file content. Optional — formats that
   * can't write back as text omit this method. Callers check
   * `if (adapter.save)` before invoking. Used by the text-based atomic-write
   * path (`atomicWrite`) for .md / .txt.
   */
  save?(doc: Y.Doc): string;

  /**
   * The unsaved edits as text, for a backup (ADR-057 `-unsaved`) when the
   * format's own bytes cannot be made without the file on disk. `.pmd` only:
   * its body as standard Markdown. Never a file's bytes, so nothing writes it
   * to the document's path. Read through `unsavedEditsText`, never directly.
   */
  backupText?(doc: Y.Doc): string;
}
