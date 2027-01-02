/** The Markdown a source view edits, and the version of the document it is. */
export interface MarkdownSource {
  markdown: string;
  /** SHA-256 of `markdown`, in hex. */
  revision: string;
}

/** The label of the 409 a commit gets when the document no longer reads as its `revision`. */
export const DOCUMENT_CHANGED = "DOCUMENT_CHANGED";

/** Whether a document of this format has a source view. */
export const hasSourceView = (format: string | null | undefined): boolean =>
  format === "md" || format === "pmd";
