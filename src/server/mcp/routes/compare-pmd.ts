/**
 * The `.pmd` half of `GET /api/document/compare`: the document's text beside
 * the text of the file on disk, both worked out in the parse worker.
 *
 * Every refusal is a fixed sentence: no filesystem error text (which can carry
 * an absolute path) and no parser detail from the file is passed on. A 503 is
 * worth another try; a 413 or 422 is about the file itself.
 */
import { comparePmdInWorker, PmdWorkerRefusal } from "../../file-io/md-parse.js";
import type { PmdComparePayload } from "../../file-io/md-parse-worker.js";
import { yDocToMdast } from "../../file-io/mdast-ydoc.js";
import { decodePmd, maxPmdBlocks } from "../../file-io/pmd-adapter.js";
import { readWithin } from "../../file-io/regular-file.js";
import { getDocument } from "../../yjs/provider.js";

/** A read that takes longer (a network folder that went away) is given up on. */
export const PMD_COMPARE_READ_LIMIT_MS = 20_000;

export class CompareRefusal extends Error {
  constructor(
    readonly status: 404 | 413 | 422 | 500 | 503,
    readonly error: string,
    message: string,
  ) {
    super(message);
  }
}

const ADVICE =
  "so it can't be compared, reloaded or saved into. Your edits are still here: " +
  "keep them, then use Save As to write them to a Markdown copy.";
const notReadable = () =>
  new CompareRefusal(
    422,
    "FORMAT_ERROR",
    `The file on disk isn't a Portable Markdown file Tandem can read, ${ADVICE}`,
  );
const tooLarge = () =>
  new CompareRefusal(
    413,
    "FILE_TOO_LARGE",
    `The file on disk is too large or complex for Tandem to read, ${ADVICE}`,
  );
const changing = () =>
  new CompareRefusal(
    503,
    "FILE_BUSY",
    "Another program is still writing this file. Press Refresh in a moment.",
  );
const inUse = () =>
  new CompareRefusal(
    503,
    "FILE_BUSY",
    "Tandem can't open the file on disk just now. Another program may be using it. " +
      "Press Refresh in a moment.",
  );
const notOpen = () => new CompareRefusal(404, "NOT_FOUND", "Document is not open.");

/** The file's text. One that shrinks under every try is still being written. */
async function readDisk(filePath: string): Promise<string> {
  for (let tries = 0; tries < 3; tries++) {
    const read = await readWithin<never>(filePath, () => null);
    if (read === "too-large") throw tooLarge();
    if (!Number.isNaN(read.stat.mtimeMs)) return decodePmd(read.bytes);
  }
  throw changing();
}

/** `work`, or a retryable refusal once the limit passes. */
async function withinReadLimit<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new CompareRefusal(
            503,
            "FILE_BUSY",
            "Reading the file on disk is taking too long. Press Refresh to try again.",
          ),
        ),
      PMD_COMPARE_READ_LIMIT_MS,
    );
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

const REFUSED_BY_CODE: Record<string, () => CompareRefusal> = {
  ENOENT: () => new CompareRefusal(404, "NOT_FOUND", "The file is no longer on disk."),
  ENOTDIR: () => new CompareRefusal(404, "NOT_FOUND", "The file is no longer on disk."),
  // Another program has it open, or is replacing it (Windows).
  EBUSY: inUse,
  EPERM: inUse,
  EACCES: inUse,
  ENOTREG: notReadable,
  FORMAT_ERROR: notReadable,
  PARSE_BUSY: () =>
    new CompareRefusal(
      503,
      "PARSE_BUSY",
      "Tandem is busy reading other files. Press Refresh in a moment.",
    ),
};

/** A worker limit. Opening the file has the first two too; time and memory may be this comparison's own. */
function limitRefusal(reason: unknown): CompareRefusal {
  if (reason === "parse-depth" || reason === "block-count") return tooLarge();
  return new CompareRefusal(
    413,
    "FILE_TOO_LARGE",
    "These versions are too large or complex to compare.",
  );
}

function asRefusal(err: unknown): CompareRefusal {
  if (err instanceof CompareRefusal) return err;
  if (err instanceof PmdWorkerRefusal) return notReadable();
  const { code, reason } = (err ?? {}) as { code?: string; reason?: unknown };
  if (code === "FILE_TOO_LARGE") return limitRefusal(reason);
  const known = code !== undefined && Object.hasOwn(REFUSED_BY_CODE, code);
  if (known) return REFUSED_BY_CODE[code]();
  console.error("[Compare] could not compare a .pmd file:", err);
  return new CompareRefusal(500, "INTERNAL", "Couldn't compare these versions.");
}

export interface PmdCompareInput {
  id: string;
  /** The server-owned registry's path, never request input. */
  filePath: string;
  /** Still the document this was asked about: open, at the same path, comparable. */
  stillOpen: () => boolean;
  /** The caller hung up, so nobody will read the answer. */
  gone: () => boolean;
  maxSideChars: number;
}

/** Both sides, or null when the caller has gone. Every rejection is a `CompareRefusal`. */
export async function comparePmdWithDisk(
  input: PmdCompareInput,
): Promise<PmdComparePayload | null> {
  try {
    const diskText = await withinReadLimit(readDisk(input.filePath));
    if (input.gone()) return null;
    // Only after the awaits, so a document closed meanwhile is never compared
    // as (or left behind as) an empty Y.Doc.
    const doc = input.stillOpen() ? getDocument(input.id) : undefined;
    if (!doc) throw notOpen();
    const json = await comparePmdInWorker(diskText, JSON.stringify(yDocToMdast(doc)), {
      maxBlocks: maxPmdBlocks(),
      maxSideChars: input.maxSideChars,
    });
    if (!input.stillOpen()) throw notOpen();
    return JSON.parse(json) as PmdComparePayload;
  } catch (err) {
    throw asRefusal(err);
  }
}
