import * as Y from "yjs";
import { API_PMD_COPY, API_PMD_COPY_SAVE } from "../../shared/api-paths.js";
import type { CopyRefusal, PageSize, PreparedCopy } from "../../shared/pmd/copy.js";
import { API_BASE } from "./fileUpload.js";
import { stateVectorParam } from "./pmd-pages.js";
import { BEHIND_TRIES, BEHIND_WAIT_MS } from "./pmd-pdf.js";

/**
 * "Save a copy as Portable Markdown" (`mcp/pmd-copy.ts` on the server): make
 * the copy, then save the one that was made. The server answers in fixed
 * codes; the sentences for them are here.
 */

/** Said when the document is of a kind no copy can be made from. */
export const PMD_COPY_KIND =
  "Only a Markdown file saved on this computer can be copied to Portable Markdown.";

/** Said when a name ending in .pmd is typed in Save As, which cannot make one. */
export const SAVE_AS_PMD =
  "Saving as Markdown. To make a .pmd from it, use “Save a copy as Portable Markdown” afterwards.";

/** Mirrors the server's `copyableDoc`. */
export const canCopyAsPmd = (tab?: { format?: string; source?: "file" | "upload" }): boolean =>
  tab?.format === "md" && tab.source === "file";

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
  wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<PreparedCopy | string> {
  for (let i = 0; i < BEHIND_TRIES; i++) {
    const sv = stateVectorParam(Y.encodeStateVector(ydoc));
    const answer = await post(API_PMD_COPY, { documentId, sv, pageSize, pictures }, signal);
    signal.throwIfAborted();
    if (!answer) return NO_ANSWER;
    if (answer.body.behind === true) {
      await wait(BEHIND_WAIT_MS);
      signal.throwIfAborted();
      continue;
    }
    if (answer.ok && answer.body.data) return answer.body.data as PreparedCopy;
    return refusalText(answer.body);
  }
  return "Your latest edits hadn't reached Tandem's server yet. Try again in a moment.";
}

const REFUSALS: Record<CopyRefusal, string> = {
  empty: "There is nothing in this document to put on a page yet.",
  "too-large": "This document is too large for one .pmd.",
  "too-deep": "This document has lists or quotes nested deeper than a .pmd can hold.",
  time: "This document took too long to convert. Try again when the computer is less busy.",
  superseded: "Another Tandem window started a copy, which ended this one. Try again.",
  failed: "Tandem couldn't make this copy.",
};

function refusalText(body: Answer): string {
  const reason = body.reason as CopyRefusal;
  if (body.error === "CANNOT_COPY" && Object.hasOwn(REFUSALS, reason)) return REFUSALS[reason];
  if (body.error === "UNAVAILABLE") return "The document is still opening. Try again in a moment.";
  if (body.error === "BAD_REQUEST") return PMD_COPY_KIND;
  return "The copy couldn't be made just now. Try again.";
}

export type SaveCopyOutcome =
  | { kind: "saved"; fileName: string }
  /** The server no longer holds it: make it again. */
  | { kind: "gone" }
  | { kind: "failed"; message: string };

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
  const fileName = (body.data as { fileName?: unknown } | undefined)?.fileName;
  if (ok && typeof fileName === "string") return { kind: "saved", fileName };
  if (body.reason === "gone") return { kind: "gone" };
  if (body.reason === "closed") {
    return { kind: "failed", message: "The original was closed, so no copy was saved." };
  }
  return {
    kind: "failed",
    message: typeof body.message === "string" ? body.message : "The copy couldn't be saved.",
  };
}

interface Answer {
  data?: unknown;
  behind?: unknown;
  error?: unknown;
  reason?: unknown;
  message?: unknown;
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
