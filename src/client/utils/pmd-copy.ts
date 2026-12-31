import type * as Y from "yjs";
import {
  API_PMD_COPY,
  API_PMD_COPY_OPEN,
  API_PMD_COPY_SAVE,
  API_PMD_COPY_TEXT,
} from "../../shared/api-paths.js";
import { crossBasename } from "../../shared/cross-basename.js";
import type {
  CopyRefusal,
  PageSize,
  PreparedCopy,
  SavedCopy,
  SaveRefusal,
} from "../../shared/pmd/copy.js";
import { isPmdPath } from "../../shared/pmd/path.js";
import { resolveDefaultDirectory } from "./default-directory.js";
import { API_BASE } from "./fileUpload.js";
import { saveWhereChosen } from "./native-save.js";
import { STILL_BEHIND, untilCaughtUp } from "./pmd-pages.js";

/**
 * "Save a copy as Portable Markdown" (`mcp/pmd-copy.ts` on the server): make
 * the copy, then save the one that was made, beside its original or where the
 * user chooses. The server answers in fixed codes; the sentences for them are
 * here.
 */

/** Said when the document is of a kind no copy can be made from. */
export const PMD_COPY_KIND = "Only a Markdown document can be copied to Portable Markdown.";

/** Said when Save As is given a name with an extension it cannot write. */
export const saveAsNote = (path: string, format: "md" | "txt", sourceFormat?: string): string =>
  isPmdPath(path) && sourceFormat === "md"
    ? "Saving as Markdown. To make a .pmd, use “Save a copy as Portable Markdown” instead."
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
  empty: "There is nothing in this document to put on a page yet.",
  "too-large": "This document is too large for one .pmd.",
  "too-deep": "This document has lists or quotes nested deeper than a .pmd can hold.",
  time: "This document took too long to convert. Try again when the computer is less busy.",
  superseded: "Another Tandem window started a copy, which ended this one. Try again.",
  failed: "Tandem couldn't make this copy.",
};

function refusalText({ error, reason }: Answer): string {
  if (error === "CANNOT_COPY") return wordsFor(REFUSALS, reason, "failed");
  if (error === "UNAVAILABLE") return "The document is still opening. Try again in a moment.";
  if (error === "BAD_REQUEST") return PMD_COPY_KIND;
  return "The copy couldn't be made just now. Try again.";
}

/** The words for a code from the server, or those for `other` when it is none this window knows. */
const wordsFor = <K extends string, V>(words: Record<K, V>, code: unknown, other: K): V =>
  Object.hasOwn(words, String(code)) ? words[code as K] : words[other];

export type SaveCopyOutcome =
  | { kind: "saved"; fileName: string }
  /** Saved, but Tandem couldn't open it. */
  | { kind: "unopened"; fileName: string }
  /** The one described is no longer good: make it again. `message` is for when that is done. */
  | { kind: "again"; message: string }
  /** There is no saving beside the original: the user has to say where. */
  | { kind: "elsewhere"; message: string }
  | { kind: "failed"; message: string };

export type ChosenPlaceOutcome =
  | SaveCopyOutcome
  | { kind: "downloaded" }
  /** The user closed the save window. */
  | { kind: "cancelled" };

const CHECK_IT = "Check it, then save it.";
const UNSAVED: Record<SaveRefusal, { kind: "again" | "elsewhere" | "failed"; message: string }> = {
  gone: {
    kind: "again",
    message: `That copy had expired, so Tandem made it again. ${CHECK_IT}`,
  },
  changed: {
    kind: "again",
    message: `The document has changed, so Tandem made the copy again. ${CHECK_IT}`,
  },
  denied: {
    kind: "elsewhere",
    message: "Tandem isn't allowed to write in the original's folder, so no copy was saved yet.",
  },
  "no-folder": {
    kind: "elsewhere",
    message: "The original's folder isn't there any more, so no copy was saved yet.",
  },
  "long-name": {
    kind: "elsewhere",
    message: "The original's name is too long for a copy beside it, so none was saved yet.",
  },
  closed: { kind: "failed", message: "The original was closed, so no copy was saved." },
  full: {
    kind: "failed",
    message: "The disk is full, so no copy was saved. Make some room, then try again.",
  },
  failed: { kind: "failed", message: "The copy couldn't be saved. Try again." },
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
  return savedOutcome(answer) ?? wordsFor(UNSAVED, answer.body.reason, "failed");
}

function savedOutcome({ ok, body }: Answered): SaveCopyOutcome | null {
  const saved = body.data as Partial<SavedCopy> | undefined;
  if (!ok || typeof saved?.fileName !== "string") return null;
  const { fileName, documentId } = saved;
  return { kind: documentId === null ? "unopened" : "saved", fileName };
}

/** The copy's name where nothing is known to be in its way: the original's, as a `.pmd`. */
export const plainCopyName = (filePath: string): string =>
  `${crossBasename(filePath).replace(/(?<=.)\.[^.]*$/, "")}.pmd`;

export interface ChosenPlaceRequest {
  token: string;
  /** The copy's name, to start from. */
  fileName: string;
  /** The original's own file, whose internet mark the copy takes on Windows. */
  filePath: string;
  openPaths: readonly string[];
}

/** Save the copy `token` names where the user says, and open it; in a browser, download it. */
export async function savePmdCopyWhereChosen(req: ChosenPlaceRequest): Promise<ChosenPlaceOutcome> {
  const answer = await post(API_PMD_COPY_TEXT, { token: req.token });
  if (!answer) return { kind: "failed", message: NO_ANSWER };
  const { text } = (answer.body.data ?? {}) as { text?: unknown };
  if (typeof text !== "string") return wordsFor(UNSAVED, answer.body.reason, "failed");
  const saved = await saveWhereChosen({
    save: async (invoke) =>
      invoke<string | null>("save_pmd_copy", {
        stem: req.fileName.replace(/\.pmd$/i, ""),
        startDir: await resolveDefaultDirectory(),
        contents: text,
        openPaths: req.openPaths,
        sourcePath: req.filePath,
      }),
    // Not a text type: a browser may add its own extension for one it knows.
    download: { content: text, fileName: req.fileName, mime: "application/octet-stream" },
    unwritten:
      "The copy couldn't be written there. Try another folder or a shorter name, and check that the disk has room.",
    failed: "The copy couldn't be saved. Try again.",
  });
  if (saved.kind !== "saved") return saved;
  const filePath = saved.fileName;
  const opened = await post(API_PMD_COPY_OPEN, { token: req.token, filePath });
  return (
    (opened && savedOutcome(opened)) || { kind: "unopened", fileName: crossBasename(filePath) }
  );
}

interface Answer {
  data?: unknown;
  behind?: unknown;
  error?: unknown;
  reason?: unknown;
}

interface Answered {
  ok: boolean;
  body: Answer;
}

async function post(
  path: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Answered | null> {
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
