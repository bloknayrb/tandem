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

/**
 * A comparison that has waited this long for its turn in the worker is given
 * up on, so the read, the wait and the work (25 s) end inside the window's own
 * limit (`COMPARE_TIMEOUT_MS`, 60 s).
 */
export const PMD_COMPARE_QUEUE_LIMIT_MS = 10_000;

/** A read that takes longer (a network folder that went away) is given up on. */
export const PMD_COMPARE_READ_LIMIT_MS = 20_000;

export class CompareRefusal extends Error {
  constructor(
    readonly status: 404 | 409 | 413 | 422 | 500 | 503,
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
const busy = () =>
  new CompareRefusal(
    503,
    "PARSE_BUSY",
    "Tandem is busy reading other files. Press Refresh in a moment.",
  );
const notAllowed = () =>
  new CompareRefusal(
    422,
    "NOT_ALLOWED",
    `Tandem isn't allowed to read the file on disk, ${ADVICE}`,
  );
const changed = () =>
  new CompareRefusal(
    409,
    "CONFLICT",
    "The document changed while it was being compared. Press Refresh to try again.",
  );
/** On Windows also a file another program holds or is replacing; elsewhere only its permissions. */
const denied = () => (process.platform === "win32" ? inUse() : notAllowed());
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

const slowRead = () =>
  new CompareRefusal(
    503,
    "FILE_BUSY",
    "Reading the file on disk is taking too long. Press Refresh to try again.",
  );

/** `work`, or a retryable refusal once the limit passes. */
async function within<T>(ms: number, refusal: () => CompareRefusal, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(refusal()), ms);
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
  EBUSY: inUse,
  EPERM: denied,
  EACCES: denied,
  ENOTREG: notReadable,
  // Windows can't open a folder; elsewhere it opens and is ENOTREG.
  EISDIR: notReadable,
  FORMAT_ERROR: notReadable,
  PARSE_BUSY: busy,
};

/** A worker limit. The first two are the file's own, as opening it would find; the rest may be the comparison's. */
function limitRefusal(reason: unknown): CompareRefusal {
  if (reason === "parse-depth" || reason === "block-count") return tooLarge();
  // Not a 413, which the window reads as the file's own fault.
  return new CompareRefusal(
    503,
    "COMPARE_TOO_LARGE",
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
  /** Is it still the document this was asked about: open, at the same path, comparable? */
  state: () => "same" | "changed" | "closed";
  /** The caller hung up, so nobody will read the answer. */
  gone: () => boolean;
  maxSideChars: number;
}

function checkState({ state }: PmdCompareInput): void {
  const now = state();
  if (now === "closed") throw notOpen();
  if (now === "changed") throw changed();
}

/** The worker's answer, or null when the caller left before the job's turn came. */
async function compareInTurn(
  input: PmdCompareInput,
  diskText: string,
  editedJson: string,
): Promise<string | null> {
  let started: () => void = () => {};
  const turn = new Promise<void>((resolve) => {
    started = resolve;
  });
  let givenUp = false;
  const job = comparePmdInWorker(diskText, editedJson, {
    maxBlocks: maxPmdBlocks(),
    maxSideChars: input.maxSideChars,
    // Asked when its turn comes: the queue is the one saves and opens wait in.
    wanted: () => {
      started();
      return !givenUp && !input.gone();
    },
  });
  // A job refused outright never gets a turn.
  await within(PMD_COMPARE_QUEUE_LIMIT_MS, busy, Promise.race([turn, job])).catch((err) => {
    givenUp = true;
    job.catch(() => undefined); // Its own end is of no interest any more.
    throw err;
  });
  return job;
}

/** Both sides, or null when the caller has gone. Every rejection is a `CompareRefusal`. */
export async function comparePmdWithDisk(
  input: PmdCompareInput,
): Promise<PmdComparePayload | null> {
  try {
    const diskText = await within(PMD_COMPARE_READ_LIMIT_MS, slowRead, readDisk(input.filePath));
    if (input.gone()) return null;
    // Only after the awaits, so a document closed meanwhile is never compared
    // as (or left behind as) an empty Y.Doc.
    checkState(input);
    const doc = getDocument(input.id);
    if (!doc) throw notOpen();
    const json = await compareInTurn(input, diskText, JSON.stringify(yDocToMdast(doc)));
    if (json === null) return null;
    checkState(input);
    return JSON.parse(json) as PmdComparePayload;
  } catch (err) {
    throw asRefusal(err);
  }
}
