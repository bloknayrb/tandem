import type * as Y from "yjs";
import { API_PMD_COPY, API_PMD_COPY_SAVE } from "../../shared/api-paths.js";
import type {
  CopyRefusal,
  PageSize,
  PreparedCopy,
  SavedCopy,
  SaveRefusal,
} from "../../shared/pmd/copy.js";
import { isPmdPath } from "../../shared/pmd/path.js";
import { API_BASE } from "./fileUpload.js";
import { STILL_BEHIND, untilCaughtUp } from "./pmd-pages.js";

/**
 * "Save a copy as Portable Markdown" (`mcp/pmd-copy.ts` on the server): make
 * the copy, then save the one that was made. The server answers in fixed
 * codes; the sentences for them are here.
 */

/** Said when the document is of a kind no copy can be made from. */
export const PMD_COPY_KIND =
  "Only a Markdown file saved on this computer can be copied to Portable Markdown.";

/** Said when Save As is given a name with an extension it cannot write. */
export const saveAsNote = (path: string, format: "md" | "txt", sourceFormat?: string): string =>
  isPmdPath(path) && sourceFormat === "md"
    ? "Saving as Markdown. To make a .pmd from it, use “Save a copy as Portable Markdown” afterwards."
    : `Saving as ${format.toUpperCase()} — only .md and .txt are supported.`;

/**
 * Letter where it is the everyday size, A4 elsewhere. A language tag with no
 * region ("en") stands for its likeliest one.
 */
export function usualPageSize(language: string): PageSize {
  try {
    const region = new Intl.Locale(language).maximize().region;
    return ["US", "CA", "MX"].includes(region ?? "") ? "letter" : "a4";
  } catch {
    return "a4";
  }
}

export interface CopyRequest {
  documentId: string;
  ydoc: Y.Doc;
  pageSize: PageSize;
  pictures: boolean;
}

const NO_ANSWER = "Tandem's server didn't answer. Try again.";

/** The copy the server made and holds, or what to tell the user. Rejects only when `signal` aborts. */
export async function preparePmdCopy(
  { documentId, ydoc, pageSize, pictures }: CopyRequest,
  signal: AbortSignal,
  wait?: (ms: number) => Promise<void>,
): Promise<PreparedCopy | string> {
  const ask = async (sv: string): Promise<PreparedCopy | string> => {
    signal.throwIfAborted();
    const answer = await post(API_PMD_COPY, { documentId, sv, pageSize, pictures }, signal);
    signal.throwIfAborted();
    if (!answer) return NO_ANSWER;
    if (answer.body.behind === true) return "behind";
    if (answer.ok && answer.body.data) return answer.body.data as PreparedCopy;
    return refusalText(answer.body);
  };
  const made = await untilCaughtUp(ydoc, ask, wait);
  signal.throwIfAborted();
  return made === "behind" ? STILL_BEHIND : made;
}

const REFUSALS: Record<CopyRefusal, string> = {
  installed:
    "This file came with Tandem, and an update could remove a copy saved beside it. Save the file somewhere of your own with Save As first.",
  empty: "There is nothing in this document to put on a page yet.",
  "too-large": "This document is too large for one .pmd.",
  "too-deep": "This document has lists or quotes nested deeper than a .pmd can hold.",
  time: "This document took too long to convert. Try again when the computer is less busy.",
  superseded: "Another Tandem window started a copy, which ended this one. Try again.",
  failed: "Tandem couldn't make this copy.",
};

function refusalText({ error, reason }: Answer): string {
  if (error === "CANNOT_COPY") return sentence(REFUSALS, reason, "failed");
  if (error === "UNAVAILABLE") return "The document is still opening. Try again in a moment.";
  if (error === "BAD_REQUEST") return PMD_COPY_KIND;
  return "The copy couldn't be made just now. Try again.";
}

/** The words for a code from the server, or those for `other` when it is none this window knows. */
const sentence = <K extends string>(words: Record<K, string>, code: unknown, other: K): string =>
  Object.hasOwn(words, String(code)) ? words[code as K] : words[other];

export type SaveCopyOutcome =
  | { kind: "saved"; fileName: string }
  /** Saved, but Tandem couldn't open it. */
  | { kind: "unopened"; fileName: string }
  /** The one described is no longer good: make it again. `message` is for when that is done. */
  | { kind: "again"; message: string }
  | { kind: "failed"; message: string };

const CHECK_IT = "Check it, then press Save copy.";
const AGAIN: Record<string, string> = {
  gone: `That copy had expired, so Tandem made it again. ${CHECK_IT}`,
  changed: `The document has changed, so Tandem made the copy again. ${CHECK_IT}`,
};

const SAVE_REFUSALS: Record<Exclude<SaveRefusal, "gone" | "changed">, string> = {
  closed: "The original was closed, so no copy was saved.",
  denied:
    "Tandem isn't allowed to write in the original's folder. Save the original somewhere else with Save As first.",
  full: "The disk is full, so no copy was saved. Make some room, then try again.",
  "no-folder": "The original's folder isn't there any more, so no copy was saved.",
  "long-name": "The original's name is too long for a copy beside it. Give it a shorter one first.",
  failed: "The copy couldn't be saved. Try again.",
};

/** Save the copy `token` names, beside its original, and open it. */
export async function savePmdCopy(token: string): Promise<SaveCopyOutcome> {
  const answer = await post(API_PMD_COPY_SAVE, { token });
  if (!answer) {
    // It may have been saved all the same: the answer is what got lost.
    return {
      kind: "failed",
      message: "Tandem's server didn't answer. Look for the new file before you try again.",
    };
  }
  const { ok, body } = answer;
  const saved = body.data as Partial<SavedCopy> | undefined;
  if (ok && typeof saved?.fileName === "string") {
    const { fileName, documentId } = saved;
    return { kind: documentId === null ? "unopened" : "saved", fileName };
  }
  const reason = String(body.reason);
  if (Object.hasOwn(AGAIN, reason)) return { kind: "again", message: AGAIN[reason] };
  return { kind: "failed", message: sentence(SAVE_REFUSALS, reason, "failed") };
}

interface Answer {
  data?: unknown;
  behind?: unknown;
  error?: unknown;
  reason?: unknown;
}

async function post(
  path: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{ ok: boolean; body: Answer } | null> {
  try {
    const res = await fetch(`${API_BASE}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
    return { ok: res.ok, body: ((await res.json().catch(() => null)) as Answer | null) ?? {} };
  } catch {
    return null;
  }
}
