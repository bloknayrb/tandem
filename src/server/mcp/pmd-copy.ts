/**
 * "Save a copy as Portable Markdown": a Markdown file on disk to a new `.pmd`
 * beside it, in two steps, for Tandem's own window (`routes/pmd-copy.ts`).
 *
 * The first makes the whole file and says what it lost on the way; the second
 * writes those bytes, so what is saved is what was reported. Nothing of the
 * document goes back to the window but its name, counts, and the addresses of
 * its pictures.
 *
 * One copy is held at a time, for five minutes: the window shows one, and asks
 * for another whenever a choice in it changes. The original is never written.
 * Comments and notes stay with it (Bryan, 2026-12-30).
 */
import { randomUUID } from "node:crypto";
import path from "node:path";
import type * as Y from "yjs";
import { MAX_FILE_SIZE } from "../../shared/constants.js";
import type {
  CopyPages,
  CopyRefusal,
  CopyReport,
  PageSize,
  PreparedCopy,
} from "../../shared/pmd/copy.js";
import { docHash } from "../annotations/doc-hash.js";
import { commentChoice } from "../annotations/pmd-comment-store.js";
import { envelopeFilePresent } from "../annotations/store.js";
import { openFromDisk } from "../documents/open.js";
import { getOpenDocs, type OpenDoc } from "../documents/registry.js";
import { readDocumentPictures } from "../file-io/document-pictures.js";
import { stripBom, toLf } from "../file-io/line-endings.js";
import { countUnwrittenMarks } from "../file-io/lost-marks.js";
import { saveMarkdown } from "../file-io/markdown.js";
import { besidePath, writeBeside } from "../file-io/new-file-beside.js";
import type { CopyPicture } from "../file-io/pmd/new-file/write.js";
import { type CopyOutcome, cancelCopy, makeCopy } from "../file-io/pmd-new-file.js";
import { sessionNamesNewestFirst } from "../session/manager.js";

export const COPY_KEPT_MS = 5 * 60_000;

/** Room for the starter fonts and the file's other parts, as base64. */
const FONTS_RESERVE = 3 * 1024 * 1024;

interface Held {
  token: string;
  documentId: string;
  text: string;
  expires: number;
}

let held: Held | null = null;
let dropLater: NodeJS.Timeout | undefined;
/** Counts requests for a copy, so only the newest one's answer is held. */
let newest = 0;

function hold(copy: Held | null): void {
  held = copy;
  clearTimeout(dropLater);
  if (!copy) return;
  dropLater = setTimeout(() => {
    held = null;
  }, copy.expires - Date.now());
  dropLater.unref();
}

/** Forget the copy held and end the one being made. */
function dropCopy(): void {
  newest++;
  hold(null);
  cancelCopy();
}

export interface CopyChoices {
  pageSize: PageSize;
  /** Whether pictures from the document's folder go in. */
  pictures: boolean;
}

/** The open `.md` file `id` names, or undefined. Scratchpads and uploads have no folder. */
export function copyableDoc(id: unknown): OpenDoc | undefined {
  const open = typeof id === "string" ? getOpenDocs().get(id) : undefined;
  return open?.format === "md" && open.source === "file" ? open : undefined;
}

/**
 * Make the copy of `open`, whose content is `doc`, and hold it. Ends any other.
 * `unwanted` ends this one alone: by the time a window's old request is known
 * to be dropped, its next one may be under way.
 */
export async function prepareCopy(
  open: OpenDoc,
  doc: Y.Doc,
  choices: CopyChoices,
  unwanted: AbortSignal,
): Promise<PreparedCopy | CopyRefusal> {
  dropCopy();
  const mine = newest;
  unwanted.addEventListener("abort", () => {
    if (mine === newest) dropCopy();
  });
  const { id: documentId, filePath } = open;
  const markdown = stripBom(toLf(saveMarkdown(doc)));
  const unwritten = countUnwrittenMarks(doc);
  const maxChars = Math.max(0, MAX_FILE_SIZE - FONTS_RESERVE - 2 * Buffer.byteLength(markdown));
  let read: CopyPicture[] = [];
  const made = await makeCopy({
    markdown,
    name: path.basename(filePath, path.extname(filePath)),
    pageSize: choices.pageSize,
    readPictures: async (urls, signal) => {
      read = choices.pictures
        ? await readDocumentPictures({ filePath, urls, maxChars, signal })
        : urls.map((url) => ({ url, reason: "off" }));
      return read;
    },
  });
  if (mine !== newest) return "superseded";
  if (!made.ok) return refusal(made.reason);
  const token = randomUUID();
  hold({ token, documentId, text: made.text, expires: Date.now() + COPY_KEPT_MS });
  return {
    token,
    fileName: path.basename(besidePath(filePath, ".pmd")),
    report: withUnwritten(made.report, unwritten),
    included: included(read, made.report),
    pages: pagesOf(made.pages),
  };
}

function withUnwritten(report: CopyReport, count: number): CopyReport {
  if (count === 0) return report;
  return { ...report, changes: { ...report.changes, "editor-mark": count } };
}

function included(read: readonly CopyPicture[], report: CopyReport): PreparedCopy["included"] {
  const left = new Set(report.pictures.left.map((p) => p.url));
  return read.flatMap((p) =>
    "base64" in p && !left.has(p.url)
      ? [{ url: p.url, bytes: Buffer.byteLength(p.base64, "base64") }]
      : [],
  );
}

const CHARACTER_PROBLEMS = new Set(["missing-glyph", "unsupported-script", "not-implemented"]);

function pagesOf(pages: Extract<CopyOutcome, { ok: true }>["pages"]): CopyPages {
  if ("unknown" in pages) return { problem: "not-checked" };
  if (pages.pages > 0) {
    const wide = pages.problems.filter((p) => p.code === "overfull-line");
    const wideTables = wide.filter((p) => p.message.startsWith("a table")).length;
    return { count: pages.pages, wideTables, wideLines: wide.length - wideTables };
  }
  const stops = pages.problems.filter((p) => !p.warning);
  return { problem: stops.some((p) => CHARACTER_PROBLEMS.has(p.code)) ? "characters" : "other" };
}

function refusal(reason: Extract<CopyOutcome, { ok: false }>["reason"]): CopyRefusal {
  switch (reason) {
    case "empty":
    case "too-large":
    case "too-deep":
    case "time":
    case "superseded":
      return reason;
    default:
      return "failed";
  }
}

/** Why a prepared copy could not be saved: it is no longer held, or its original is closed. */
export type SaveRefusal = "gone" | "closed";

export interface SavedCopy {
  documentId: string;
  fileName: string;
}

/**
 * Write the held copy beside its original and open it. The copy is taken
 * before the first await, so a second press writes nothing, and given back
 * when the write fails, so the user can make room and try again.
 */
export async function saveCopy(token: string): Promise<SavedCopy | SaveRefusal> {
  if (!held || held.token !== token) return "gone";
  const copy = held;
  // The document as it is now: it may have been renamed or closed since.
  const open = copyableDoc(copy.documentId);
  hold(null);
  if (!open) return "closed";
  const mine = newest;
  let target: string;
  try {
    target = await writeBeside(open.filePath, ".pmd", copy.text, isRemembered);
  } catch (err) {
    if (mine === newest) hold(copy);
    throw err;
  }
  const fileName = path.basename(target);
  try {
    const opened = await openFromDisk(target);
    return { documentId: opened.documentId, fileName };
  } catch (err) {
    console.warn("[PMD] the new copy did not open:", (err as NodeJS.ErrnoException).code);
    throw Object.assign(new Error(`${fileName} was saved, but Tandem couldn't open it.`), {
      code: "OPEN_FAILED",
    });
  }
}

/**
 * Whether Tandem still holds something for a path no file is at: a tab, or the
 * comments, the comment answer, or the unsaved edits of a file deleted since.
 * A new file there would take them on as its own.
 */
async function isRemembered(candidate: string): Promise<boolean> {
  const hash = docHash(candidate);
  if ([...getOpenDocs().values()].some((d) => docHash(d.filePath) === hash)) return true;
  if (commentChoice(candidate) !== undefined) return true;
  if (await envelopeFilePresent(hash)) return true;
  return (await sessionNamesNewestFirst(candidate)).length > 0;
}
