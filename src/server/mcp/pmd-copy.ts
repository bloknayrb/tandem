/**
 * "Save a copy as Portable Markdown": an open Markdown document to a new
 * `.pmd`, in two steps, for Tandem's own window (`routes/pmd-copy.ts`).
 *
 * The first makes the whole file and says what it lost on the way: its name,
 * counts, the names of the document's front matter fields, and those of its
 * pictures. The second writes those bytes beside the original, or hands them
 * to the window for the user to say where, so what is saved is what was
 * reported.
 *
 * One copy is held at a time, for five minutes: the window shows one, and asks
 * for another whenever a choice in it changes. The original is never written.
 * Comments and notes stay with it (Bryan, 2026-12-30).
 */
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import type * as Y from "yjs";
import { MAX_FILE_SIZE } from "../../shared/constants.js";
import {
  type CopyPages,
  type CopyRefusal,
  type CopyReport,
  canCopyAsPmd,
  type PageSize,
  type PreparedCopy,
  type SavedCopy,
  type SaveRefusal,
} from "../../shared/pmd/copy.js";
import { isRightToLeft } from "../../shared/pmd/right-to-left.js";
import { isInTandemFolder } from "../documents/editable-tier.js";
import { getOpenDocs, type OpenDoc } from "../documents/registry.js";
import {
  leavePictures,
  type ReadPicture,
  readDocumentPictures,
} from "../file-io/document-pictures.js";
import { stripBom, toLf } from "../file-io/line-endings.js";
import { countUnwritten, type Unwritten } from "../file-io/lost-marks.js";
import { saveMarkdown } from "../file-io/markdown.js";
import { type CopyOutcome, cancelCopy, makeCopy } from "../file-io/pmd-new-file.js";
import { changesOf } from "../yjs/content-changes.js";
import { getDocument } from "../yjs/provider.js";
import { newFileName, openChosenFile, openNewFile, writeNewFile } from "./new-file-tab.js";

export const COPY_KEPT_MS = 5 * 60_000;

/** Room for the starter fonts and the file's other parts, as base64. */
const FONTS_RESERVE = 3 * 1024 * 1024;

interface Held {
  token: string;
  documentId: string;
  text: string;
  /** What it was made from: the content of `doc` after this many changes. */
  doc: Y.Doc;
  changes: number;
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
  }, COPY_KEPT_MS);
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

/** The open Markdown document `id` names, or undefined. */
export function copyableDoc(id: unknown): OpenDoc | undefined {
  const open = typeof id === "string" ? getOpenDocs().get(id) : undefined;
  return canCopyAsPmd(open) ? open : undefined;
}

/**
 * Whether its copy goes beside it. A scratchpad or an upload has no folder, and
 * a copy beside a file in one of Tandem's own would be hard to find, or lost to
 * the next update.
 */
const hasPlaceBeside = ({ source, filePath }: OpenDoc): boolean =>
  source === "file" && !isInTandemFolder(filePath);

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
  const { id: documentId, filePath, source } = open;
  const name = path.basename(filePath, path.extname(filePath));
  const beside = hasPlaceBeside(open);
  const markdown = stripBom(toLf(saveMarkdown(doc)));
  const unwritten = countUnwritten(doc);
  const changes = changesOf(doc);
  const maxChars = Math.max(0, MAX_FILE_SIZE - FONTS_RESERVE - 2 * Buffer.byteLength(markdown));
  const none = !choices.pictures ? "off" : source !== "file" ? "no-folder" : null;
  let read: ReadPicture[] = [];
  const made = await makeCopy({
    markdown,
    name,
    pageSize: choices.pageSize,
    readPictures: async (urls, signal) => {
      read = none
        ? leavePictures(urls, none)
        : await readDocumentPictures({ filePath, urls, maxChars, signal });
      return read;
    },
  });
  // Where the free name can't be told, the save says why.
  const plain = `${name}.pmd`;
  const fileName = beside ? await newFileName(filePath, ".pmd").catch(() => plain) : plain;
  if (mine !== newest) return "superseded";
  if (!made.ok) return refusal(made.reason);
  const token = randomUUID();
  hold({ token, documentId, text: made.text, doc, changes });
  const { title: _, ...report } = withUnwritten(made.report, unwritten);
  return {
    token,
    fileName,
    beside,
    report,
    included: included(read, made.report),
    pages: pagesOf(made.pages),
  };
}

function withUnwritten(report: CopyReport, { marks, mergedCells }: Unwritten): CopyReport {
  const changes = { ...report.changes };
  if (marks > 0) changes["editor-mark"] = marks;
  if (mergedCells > 0) changes["merged-cell"] = mergedCells;
  return { ...report, changes };
}

/** Each file once, whatever addresses name it. */
function included(read: readonly ReadPicture[], report: CopyReport): PreparedCopy["included"] {
  const left = new Set(report.pictures.left.map((p) => p.url));
  const files = new Map<string, number>();
  for (const p of read) {
    if (!("base64" in p) || left.has(p.url)) continue;
    files.set(p.file ?? p.url, Buffer.byteLength(p.base64, "base64"));
  }
  return [...files].map(([file, bytes]) => ({ file, bytes }));
}

const isCharacterProblem = ({ code, message }: { code: string; message: string }): boolean =>
  code === "missing-glyph" ||
  code === "unsupported-script" ||
  (code === "not-implemented" && isRightToLeft(message));

function pagesOf(pages: Extract<CopyOutcome, { ok: true }>["pages"]): CopyPages {
  if ("unknown" in pages) return { problem: "not-checked" };
  if (pages.pages > 0) {
    const wide = pages.problems.filter((p) => p.code === "overfull-line");
    const wideTables = wide.filter((p) => p.message.startsWith("a table")).length;
    return { count: pages.pages, wideTables, wideLines: wide.length - wideTables };
  }
  const stops = pages.problems.filter((p) => !p.warning);
  return { problem: stops.some(isCharacterProblem) ? "characters" : "other" };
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

/**
 * The copy `token` names, and its original as it is now, since that may have
 * been renamed, closed, or changed since. After the last two it is no use to
 * anyone, so it is dropped.
 */
function heldCopy(token: string): { copy: Held; open: OpenDoc } | SaveRefusal {
  if (!held || held.token !== token) return "gone";
  const copy = held;
  const open = copyableDoc(copy.documentId);
  if (open && getDocument(open.id) === copy.doc && changesOf(copy.doc) === copy.changes) {
    return { copy, open };
  }
  hold(null);
  return open ? "changed" : "closed";
}

const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

/**
 * The last copy handed out, by which its file is known again. Kept apart from
 * the copy and with no time limit: the save window can stay open for as long
 * as the user likes, and the document can change meanwhile.
 */
let handedOut: { token: string; hash: string } | null = null;

/** The held copy itself, for the user to save where they choose. It stays held. */
export function copyText(token: string): { text: string } | SaveRefusal {
  const found = heldCopy(token);
  if (typeof found === "string") return found;
  const { text } = found.copy;
  handedOut = { token, hash: sha256(text) };
  return { text };
}

/**
 * Write the held copy beside its original and open it. The copy is taken
 * before the first await, so a second press writes nothing, and given back
 * when the write fails, so the user can make room and try again.
 */
export async function saveCopy(token: string): Promise<SavedCopy | SaveRefusal> {
  const found = heldCopy(token);
  if (typeof found === "string") return found;
  const { copy, open } = found;
  if (!hasPlaceBeside(open)) return "no-folder";
  hold(null);
  const mine = newest;
  let target: string;
  try {
    target = await writeNewFile(open.filePath, ".pmd", copy.text);
  } catch (err) {
    if (mine === newest) hold(copy);
    return whyUnsaved(err);
  }
  return opened(target, openNewFile);
}

/**
 * Open the copy the user saved at `filePath`, from the text `copyText` gave for
 * `token`. Once, and only a file holding exactly that text: for any other, what
 * `openChosenFile` puts aside is its own.
 */
export async function openSavedCopy(token: string, filePath: string): Promise<SavedCopy | "gone"> {
  const mine = handedOut;
  if (mine?.token !== token) return "gone";
  const isCopy = (bytes: Buffer): boolean => {
    if (handedOut !== mine || sha256(bytes) !== mine.hash) return false;
    handedOut = null;
    return true;
  };
  return opened(filePath, (target) => openChosenFile(target, isCopy));
}

async function opened(target: string, open: typeof openNewFile): Promise<SavedCopy> {
  const fileName = path.basename(target);
  try {
    return { documentId: (await open(target)).documentId, fileName };
  } catch (err) {
    console.warn("[PMD] the new copy did not open:", codeOf(err));
    return { documentId: null, fileName };
  }
}

/** Node's own message would name the file, so only its code is logged. */
const codeOf = (err: unknown) => (err as NodeJS.ErrnoException).code ?? "unknown";

const WRITE_FAILURES: Record<string, SaveRefusal> = {
  PERMISSION_DENIED: "denied",
  EROFS: "denied",
  ENOSPC: "full",
  EDQUOT: "full",
  ENOENT: "no-folder",
  ENOTDIR: "no-folder",
  ENAMETOOLONG: "long-name",
};

function whyUnsaved(err: unknown): SaveRefusal {
  const code = codeOf(err);
  console.warn("[PMD] the new copy was not saved:", code);
  return Object.hasOwn(WRITE_FAILURES, code) ? WRITE_FAILURES[code] : "failed";
}
