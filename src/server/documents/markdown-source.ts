import { createHash } from "node:crypto";
import type * as Y from "yjs";
import type { MarkdownSource } from "../../shared/markdown-source.js";
import { stripBom, toLf } from "../file-io/line-endings.js";
import { saveMarkdown } from "../file-io/markdown.js";

/**
 * A document's Markdown as the source view shows it, and which version it is.
 *
 * The text is what a save writes, less two marks of the file's encoding that a
 * textarea cannot show and would lose: the BOM (#1823) and CRLF line endings. A
 * commit puts both back from what the document recorded.
 *
 * `revision` is a hash of that text, not a Yjs state vector: a comment, or an
 * edit undone, changes the document without changing what the view shows.
 */
export function readMarkdownSource(doc: Y.Doc): MarkdownSource {
  const markdown = toLf(stripBom(saveMarkdown(doc)));
  return { markdown, revision: createHash("sha256").update(markdown, "utf-8").digest("hex") };
}

/**
 * The document no longer holds the text the caller's edits started from. Thrown
 * before anything is changed, with the text it holds now, for the caller to
 * merge its edits into.
 */
export class DocumentChangedError extends Error {
  readonly code = "DOCUMENT_CHANGED";
  constructor(readonly source: MarkdownSource) {
    super("The document changed after this text was read. Nothing was applied.");
  }
}

/** Throws {@link DocumentChangedError} unless `doc` still reads as `revision`. */
export function assertSourceUnchanged(doc: Y.Doc, revision: string): void {
  const now = readMarkdownSource(doc);
  if (now.revision !== revision) throw new DocumentChangedError(now);
}
