/**
 * The Portable Markdown (`.pmd`) format adapter.
 *
 * A `.pmd` is a container (PMD 0.1): a `meta` section, a `body` in a strict
 * Markdown dialect, and optional `style`, `asset`, `layout`, `form`,
 * `signature` and `comments` sections. Only the body enters the Y.Doc; the
 * other sections stay on disk and reach no Claude path.
 *
 * Three rules this module exists to keep:
 *
 *  - **Reading runs in the worker, always** (`loadPmdInWorker`). The file is
 *    untrusted structure, so even a small one never parses on the main thread.
 *  - **There is no `save`.** A `.pmd`'s bytes need the file on disk (the body
 *    is merged into it), so they are made only by `documents/pmd-save.ts` on an
 *    explicit save. Every caller that reads `adapter.save` as "the file's
 *    bytes" therefore skips a `.pmd` rather than overwrite one with Markdown.
 *  - **`backupText` is standard Markdown**, for the unsaved-edits backup only,
 *    and a restore reads it with this format's reader (`pmd/backup.ts`).
 *    Compare writes both its sides in the worker instead (`pmd/compare.ts`).
 */

import type * as Y from "yjs";
import { Y_MAP_DOCUMENT_META, Y_MAP_PMD_OLDER_FORMS } from "../../shared/constants.js";
import { MIN_STATE_BYTES_PER_BLOCK } from "../documents/block-count.js";
import { MAX_DOCUMENT_STATE_BYTES } from "../yjs/provider.js";
import { type MarkdownRoot, pmdBackupText } from "./markdown.js";
import { loadPmdInWorker, PmdWorkerRefusal } from "./md-parse.js";
import type { PmdLoadPayload } from "./md-parse-worker.js";
import { mdastToYDoc } from "./mdast-ydoc.js";
import { describePmdFileError } from "./pmd/file.js";
import { hiddenTextNotice } from "./pmd/hidden-text.js";
import type { FormatAdapter, LoadIssue, Prepared } from "./types.js";

/** Decode a `.pmd`'s bytes, refusing invalid UTF-8 rather than writing U+FFFD back later. */
export function decodePmd(content: string | Buffer): string {
  if (typeof content === "string") return content;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content);
  } catch {
    throw pmdFormatError("This Portable Markdown file is not valid UTF-8 text.");
  }
}

/** Most blocks a `.pmd` may hold: more would pass the sync-state limit whatever is in them. */
export function maxPmdBlocks(): number {
  return Math.floor(MAX_DOCUMENT_STATE_BYTES / MIN_STATE_BYTES_PER_BLOCK);
}

/** A refusal to open, under the code an unreadable format gets. */
export function pmdFormatError(message: string): Error & { code: "FORMAT_ERROR" } {
  return Object.assign(new Error(message), { code: "FORMAT_ERROR" as const });
}

/** The notice for a file Tandem opens but will not save into. */
function unsafeNotice(c: PmdLoadPayload["conditions"]): string {
  const why = c.cr
    ? "it has Windows line endings (CR)"
    : c.bom
      ? "it starts with a byte-order mark"
      : "it does not end with exactly %PMD:end and one line break";
  return (
    `Tandem can't save into this file because ${why}. You can edit it, and ` +
    "Save As writes your edits to a Markdown copy beside it."
  );
}

function issueCountNotice(count: number): string {
  return (
    // Counted by the line each issue starts on: an HTML block or an unclosed
    // fence is one place however many lines it runs to.
    `${count} place${count === 1 ? "" : "s"} in this file's text ${count === 1 ? "doesn't" : "don't"} follow Portable ` +
    "Markdown exactly, so what doesn't is kept as written."
  );
}

/**
 * What opening the file tells the user, as one notice: every issue
 * shares one notification key, so a second would replace the first, and the
 * warning that Tandem can't save into the file must not be lost.
 */
function loadIssues(payload: PmdLoadPayload): LoadIssue[] {
  const { bom, cr, unterminated } = payload.conditions;
  const parts = [
    ...(bom || cr || unterminated ? [unsafeNotice(payload.conditions)] : []),
    ...(payload.hidden ? [hiddenTextNotice("This file holds")] : []),
    ...(payload.issueCount > 0 ? [issueCountNotice(payload.issueCount)] : []),
  ];
  if (parts.length === 0) return [];
  return [{ message: parts.join(" ") }];
}

/** `asBefore8`: `ParseBodyOptions.asBefore8`. */
export async function parsePmd(content: string | Buffer, asBefore8 = false): Promise<Prepared> {
  const text = decodePmd(content);
  let payload: PmdLoadPayload;
  try {
    const json = await loadPmdInWorker(text, maxPmdBlocks(), {}, asBefore8);
    payload = JSON.parse(json) as PmdLoadPayload;
  } catch (err) {
    if (err instanceof PmdWorkerRefusal && "pmdFile" in err.refusal) {
      throw pmdFormatError(describePmdFileError(err.refusal.pmdFile));
    }
    throw err;
  }
  const { bom, cr, unterminated } = payload.conditions;
  return {
    format: "pmd",
    tree: payload.tree as MarkdownRoot,
    issues: loadIssues(payload),
    unsafe: bom || cr || unterminated,
    hidden: payload.hidden,
  };
}

export const pmdAdapter: FormatAdapter = {
  parse: (content) => parsePmd(content),
  apply(doc, prepared) {
    if (prepared.format !== "pmd") return [];
    mdastToYDoc(doc, prepared.tree);
    doc.getMap(Y_MAP_DOCUMENT_META).delete(Y_MAP_PMD_OLDER_FORMS);
    return [];
  },
  backupText(doc: Y.Doc) {
    return pmdBackupText(doc);
  },
};
