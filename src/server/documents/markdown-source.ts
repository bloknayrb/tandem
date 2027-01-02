import { createHash } from "node:crypto";
import type * as Y from "yjs";
import { DOCUMENT_CHANGED, type MarkdownSource } from "../../shared/markdown-source.js";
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
  const known = unchangedSince.get(doc);
  if (known) return known;
  const source = sourceOf(toLf(stripBom(saveMarkdown(doc))));
  unchangedSince.set(doc, source);
  doc.once("update", () => unchangedSince.delete(doc));
  return source;
}

/**
 * Most source text a commit may hold, in bytes. Markdown over 4,096 characters
 * is parsed in a bounded worker (#2610), but one file at a time, so the routes'
 * 8 MB body limit (`reloadBody`, sized for JSON escaping) is far too loose:
 * this mirrors `tandem_appendContent`'s cap.
 */
export const MAX_SOURCE_BYTES = 1_000_000;

/** A `revision`: SHA-256 in hex. */
export const REVISION = /^[0-9a-f]{64}$/;

/** `markdown`, LF and with no BOM, under the revision that names it. */
export function sourceOf(markdown: string): MarkdownSource {
  return { markdown, revision: createHash("sha256").update(markdown, "utf-8").digest("hex") };
}

/**
 * What each document last read as, until anything in it changes. One commit
 * asks three times, and writing out a 1 MB document takes about a second.
 */
const unchangedSince = new WeakMap<Y.Doc, MarkdownSource>();

/**
 * The document no longer holds the text the caller's edits started from. Thrown
 * before anything is changed.
 */
export class DocumentChangedError extends Error {
  readonly code = DOCUMENT_CHANGED;
  constructor() {
    super("The document changed after this text was read. Nothing was applied.");
  }
}

/** Throws {@link DocumentChangedError} unless `doc` still reads as `revision`. */
export function assertSourceUnchanged(doc: Y.Doc, revision: string): void {
  if (readMarkdownSource(doc).revision !== revision) throw new DocumentChangedError();
}
