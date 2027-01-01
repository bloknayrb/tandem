/**
 * Markdown parse for opens and reloads, bounded in memory and time (#2610).
 *
 * micromark's working set is linear but large: about 2.2 KB of heap per input
 * byte for a file of tiny paragraphs, so about 1 MB of `x\n\n` exhausted a
 * default Node heap and took the whole server down, at boot restore a crash
 * loop. A few shapes are also quadratic inside micromark (one long paragraph:
 * `resolveAllText`'s splice per merge; emphasis resolution), with no released
 * fix. So a file over `INLINE_PARSE_MAX_CHARS` is parsed in a worker thread:
 * the event loop stays live, and a file past the limits below is REFUSED with
 * `FILE_TOO_LARGE` instead of freezing or crashing the server.
 *
 * Design notes that are easy to get wrong:
 *
 *  - **One worker per parse, one parse at a time.** The memory bound is per
 *    worker, so concurrent parses would multiply it; the queue holds the rest,
 *    bounded by the characters waiting (`MAX_QUEUED_CHARS`, then `PARSE_BUSY`),
 *    not by a count, so a burst of ordinary reloads (a `git checkout` under
 *    twenty open tabs) all queue.
 *  - **Boot restore has one shared budget** (`RESTORE_PARSE_BUDGET_MS`, from
 *    `startupRestoreStartedAt`), because the
 *    desktop shell kills a sidecar that has not bound within 30 s and restore
 *    runs before the bind: a per-file limit alone let two slow files loop
 *    the sidecar. A parse not started by the deadline, or cut short by it to
 *    under half its own limit, is `PARSE_BUSY`, which restore treats as
 *    transient; a timeout with at least half is `parse-time`, so a pathological
 *    file is not retried on every boot.
 *  - **The reply is parsed on the main thread**, outside the worker's limits,
 *    so the worker refuses a reply over `MAX_REPLY_CHARS` before posting it. A pathological file holds the
 *    slot for up to `PARSE_TIME_LIMIT_MS` and every large md open waits
 *    behind it — availability only, since its author already writes the
 *    user's files.
 *  - **`resourceLimits` is not enough on its own.** A worker that jumps past it
 *    can end the whole process, and a process-wide `--max-old-space-size`
 *    overrides it. `bounded-worker.ts` refuses the file first, from a watchdog,
 *    and keeps V8's limit well above that point (#2870).
 *  - **The tree comes back as a JSON string, positions stripped.** A worker's
 *    stack is bigger than the main thread's, so a structured clone of a deep
 *    tree it could build failed to deserialize here (`messageerror`), and
 *    JSON.parse is several times faster than the clone. Trees deeper than
 *    `MAX_TREE_DEPTH` are refused in the worker: the main thread's recursive
 *    walks (`mdastToYDoc`) could not take them either.
 *  - **Every way the worker can end settles the promise**: `message`,
 *    `messageerror`, `error` (out of memory included) and `exit` before a
 *    reply, plus the timer. An unlistened `error` would crash the server.
 *  - **stdout is reserved (Critical Rule 3).** `stdout: true, stderr: true`
 *    means "do not auto-pipe"; both are piped to `process.stderr` here.
 *  - **The worker file is a separate bundle**: tsup's server block builds it to
 *    `dist/server/file-io/md-parse-worker.js` beside `dist/server/index.js`;
 *    from source (tsx, vitest) the `.ts` file runs under `--import tsx`.
 */

import type { Worker } from "node:worker_threads";
import { isShuttingDown } from "../shutdown-state.js";
import { startupRestoreStartedAt } from "../startup-notices.js";
import { isOutOfMemory, startBoundedWorker } from "./bounded-worker.js";
import type { MarkdownRoot as Root } from "./markdown.js";
import type { PmdSaveRefusalKind, WorkerReply, WorkerRequest } from "./md-parse-worker.js";
import { mdParser } from "./md-parser.js";
import { stripPositionsAndMeasureDepth } from "./md-tree.js";
import type { CommentsOut } from "./pmd/comments-out.js";
import type { PmdFileError } from "./pmd/file.js";
import type { FormAnswer } from "./pmd/form-answers.js";
import type { PmdSaveSpot } from "./pmd/save-error.js";

/**
 * At or under this many characters the parse runs inline. Small on purpose:
 * emphasis resolution is quadratic within a paragraph, and `*_ ` repeated
 * took 12 s at 32 Ki characters, 3 s at 16 Ki and 0.2 s at 4 Ki.
 */
export const INLINE_PARSE_MAX_CHARS = 4 * 1024;
/**
 * The heap a parse's live data may need: realistic list- and table-heavy files
 * fit up to several MB. The refusal comes a little above it (`bounded-worker.ts`).
 */
export const PARSE_HEAP_LIMIT_MB = 2048;
/** One file's limit. Boot restore's files share `RESTORE_PARSE_BUDGET_MS` on top. */
export const PARSE_TIME_LIMIT_MS = 25_000;
/** Under the desktop app's 30 s sidecar health timeout, with room for the rest of boot. */
export const RESTORE_PARSE_BUDGET_MS = 20_000;
/**
 * Deeper trees are refused, inline or from the worker: `mdastToYDoc` and the
 * other recursive walks on the main thread overflowed at about 600 levels in a
 * cold process (2,000 once the JIT is warm). Real documents nest a few dozen.
 */
export const MAX_TREE_DEPTH = 256;
/**
 * The worker's JSON reply is parsed synchronously on the main thread. Measured
 * trees run 1 to 2 characters of JSON per byte of the document's sync state, so
 * a reply over three times `MAX_DOCUMENT_STATE_BYTES` belongs to a document the
 * sync-state limit would refuse anyway: it is refused as `parse-memory` before
 * the main thread spends its time parsing it. Below the cap that parse still
 * blocks the main thread, for longer the nearer a document is to the limit.
 */
// A literal rather than an import: `yjs/provider` is widely `vi.mock`ed, and a
// test pins it against `MAX_DOCUMENT_STATE_BYTES`.
export const MAX_REPLY_CHARS = 180 * 1024 * 1024;
/** Characters waiting for the worker; one parse always queues, whatever its size. */
export const MAX_QUEUED_CHARS = 64 * 1024 * 1024;

export type ParseLimitReason = "parse-memory" | "parse-time" | "parse-depth" | "block-count";

export interface ParseLimits {
  inlineMaxChars: number;
  heapLimitMb: number;
  timeLimitMs: number;
  maxDepth: number;
  maxReplyChars: number;
  /** Not a limit: `false` reads formulas as prose (`mdParser`). */
  math: boolean;
  /** Not a limit: `false` leaves short table rows short (`mdParser`). */
  evenTables: boolean;
}

const DEFAULT_LIMITS: ParseLimits = {
  inlineMaxChars: INLINE_PARSE_MAX_CHARS,
  heapLimitMb: PARSE_HEAP_LIMIT_MB,
  timeLimitMs: PARSE_TIME_LIMIT_MS,
  maxDepth: MAX_TREE_DEPTH,
  maxReplyChars: MAX_REPLY_CHARS,
  math: true,
  evenTables: true,
};

const SHAPE =
  "Files made of very many short lines, list items or table cells take far more room " +
  "than their size on disk, so split it into smaller files.";
const CAUSE: Record<ParseLimitReason, string> = {
  "parse-memory": `reading it needs more than ${PARSE_HEAP_LIMIT_MB / 1024} GB of memory. ${SHAPE}`,
  "parse-time": `reading it took too long. ${SHAPE}`,
  // The limit counts tree levels (a list level is two), so it names no number.
  "parse-depth": "its lists, quotes or formatting nest too deeply.",
  "block-count": `it holds too many blocks to keep in sync. ${SHAPE}`,
};

/**
 * The cause clause for `reason`, or undefined for a reason this module does not
 * raise. `forArgument` drops the advice to split a file, which a tool argument
 * does not have (#2610 review).
 */
export function describeParseLimit(reason: string, forArgument = false): string | undefined {
  if (!Object.hasOwn(CAUSE, reason)) return undefined;
  const cause = CAUSE[reason as ParseLimitReason];
  return forArgument ? cause.replace(` ${SHAPE}`, " Pass less Markdown at a time.") : cause;
}

/** `FILE_TOO_LARGE` (HTTP 413; `FORMAT_ERROR` on `tandem_open`), like every size refusal. */
export function parseLimitError(
  reason: ParseLimitReason,
  noun = "Markdown file",
): Error & {
  code: "FILE_TOO_LARGE";
  reason: ParseLimitReason;
} {
  const message =
    `Tandem could not read this ${noun}: ${CAUSE[reason]} ` +
    "If it was already open, it still shows the previous version.";
  return Object.assign(new Error(message), { code: "FILE_TOO_LARGE" as const, reason });
}

/** Parse `text` (already LF-normalized and BOM-stripped) into an mdast tree. */
export function parseMarkdownTree(text: string, limits: Partial<ParseLimits> = {}): Promise<Root> {
  const merged = { ...DEFAULT_LIMITS, ...limits };
  if (text.length <= merged.inlineMaxChars) {
    try {
      const tree = mdParser.parse(text, merged) as Root;
      if (stripPositionsAndMeasureDepth(tree) > merged.maxDepth)
        throw parseLimitError("parse-depth");
      return Promise.resolve(tree);
    } catch (err) {
      return Promise.reject(asLimitError(err));
    }
  }
  return enqueue(text.length, merged, (limits, budgetCut) =>
    runInWorker(
      { kind: "md", text, math: limits.math, evenTables: limits.evenTables, ...wire(limits) },
      limits,
      budgetCut,
    ).then((json) => JSON.parse(json) as Root),
  );
}

/** The limits the worker itself applies. */
function wire(limits: ParseLimits): { maxDepth: number; maxReplyChars: number } {
  return { maxDepth: limits.maxDepth, maxReplyChars: limits.maxReplyChars };
}

/**
 * Queue one worker job, charged `chars` against `MAX_QUEUED_CHARS`. Every job
 * kind shares the one queue, so one worker's memory is ever in use.
 */
function enqueue<T>(
  chars: number,
  merged: ParseLimits,
  run: (limits: ParseLimits, budgetCut: boolean) => Promise<T>,
): Promise<T> {
  if (isShuttingDown()) return Promise.reject(busyError("Tandem is shutting down."));
  if (queuedChars > 0 && queuedChars + chars > MAX_QUEUED_CHARS) {
    return Promise.reject(busyError("Too many large files are being read at once."));
  }
  queuedChars += chars;
  const job = tail.then(() => {
    queuedChars -= chars;
    if (isShuttingDown()) return Promise.reject(busyError("Tandem is shutting down."));
    const left = restoreBudgetLeft();
    if (left <= 0) return Promise.reject(busyError("Tandem is still reopening documents."));
    // Cut short by the restore's budget to under half its own limit: the file never
    // had a fair run, so the refusal is retryable (#2610 review). One that had at
    // least half and still timed out is `parse-time`, or a pathological file would
    // be retried, and spend the budget, on every boot.
    const timeLimitMs = Math.min(merged.timeLimitMs, left);
    return run({ ...merged, timeLimitMs }, timeLimitMs < merged.timeLimitMs / 2);
  });
  tail = job.then(
    () => undefined,
    () => undefined,
  );
  return job;
}

/** What is left of boot restore's shared budget; infinite outside a restore. */
function restoreBudgetLeft(): number {
  const start = startupRestoreStartedAt();
  return start === null ? Number.POSITIVE_INFINITY : start + RESTORE_PARSE_BUDGET_MS - Date.now();
}

/** Retryable: nothing was parsed. `PARSE_BUSY` is HTTP 503 and a tool's `PARSE_BUSY`. */
function busyError(message: string): Error & { code: "PARSE_BUSY" } {
  return Object.assign(new Error(`${message} Try again in a moment.`), {
    code: "PARSE_BUSY" as const,
  });
}

/**
 * Only a stack overflow is the depth refusal; another `RangeError` (V8's string
 * length limit, from `JSON.stringify` on a huge tree) is the memory one.
 */
export function asLimitError(err: unknown): unknown {
  if (!(err instanceof Error) || err.name !== "RangeError") return err;
  return parseLimitError(/call stack/i.test(err.message) ? "parse-depth" : "parse-memory");
}

/** True for a refusal of this module's: a `FILE_TOO_LARGE` parse limit or `PARSE_BUSY`. */
export function isParseRefusal(err: unknown): err is Error & { code: string } {
  const code = (err as { code?: unknown } | null)?.code;
  return err instanceof Error && (code === "PARSE_BUSY" || code === "FILE_TOO_LARGE");
}

let tail: Promise<void> = Promise.resolve();
let queuedChars = 0;
/** The session-text jobs, one at a time. */
let sessionTail: Promise<void> = Promise.resolve();
/** The parse worker, and at most one session-text worker beside it (#2619). */
const running = new Set<Worker>();

function workerSource(): { url: URL; execArgv?: string[] } {
  // From source this module is `src/server/file-io/md-parse.ts`; bundled, it is
  // inlined into `dist/server/index.js`, so the relative paths differ.
  return import.meta.url.endsWith(".ts")
    ? { url: new URL("./md-parse-worker.ts", import.meta.url), execArgv: ["--import", "tsx"] }
    : { url: new URL("./file-io/md-parse-worker.js", import.meta.url) };
}

/** A worker's refusal of a Portable Markdown job, carried to the caller as typed data. */
export class PmdWorkerRefusal extends Error {
  constructor(
    readonly refusal:
      | { pmdFile: PmdFileError["detail"] }
      | { pmdSave: PmdSaveRefusalKind; spot?: PmdSaveSpot },
  ) {
    super("pmd-refusal");
    this.name = "PmdWorkerRefusal";
  }
}

/** Run one job in a fresh worker and resolve with its JSON reply. */
function runInWorker(
  request: WorkerRequest,
  limits: ParseLimits,
  budgetCut = false,
  noun = "Markdown file",
): Promise<string> {
  return new Promise((resolve, reject) => {
    const { url, execArgv } = workerSource();
    const { worker: w } = startBoundedWorker(url, { heapLimitMb: limits.heapLimitMb, execArgv });
    running.add(w);
    let settled = false;
    const finish = (err: Error | null, json?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      running.delete(w);
      w.stdout.unpipe(process.stderr);
      w.stderr.unpipe(process.stderr);
      // Settled once the isolate is gone, so the queue's next worker never overlaps a dying one
      // near its heap limit (#2610 review): one parse's memory at a time.
      const settle = () => (err ? reject(err) : resolve(json as string));
      w.terminate().then(settle, settle);
    };
    // Every listener before the first await or postMessage (see header).
    w.on("message", (reply: WorkerReply) => {
      // The worker refuses a reply over `MAX_REPLY_CHARS` before posting it: `JSON.parse` runs
      // here, outside the worker's limits, and the copy would cost the main heap (#2610 review).
      if (reply.ok) return finish(null, reply.json);
      if ("reason" in reply) return finish(parseLimitError(reply.reason, noun));
      return finish(new PmdWorkerRefusal(reply));
    });
    w.on("messageerror", (err) => finish(err));
    w.on("error", (err: Error) => {
      if (isOutOfMemory(err)) finish(parseLimitError("parse-memory", noun));
      else finish(asLimitError(err) as Error);
    });
    w.on("exit", (code) =>
      finish(
        // Terminated by `shutdownMarkdownParser`: retryable, like a refused start.
        isShuttingDown()
          ? busyError("Tandem is shutting down.")
          : new Error(`The parse worker exited (code ${code}) before answering.`),
      ),
    );
    w.stdout.pipe(process.stderr, { end: false });
    w.stderr.pipe(process.stderr, { end: false });
    const timeout = () =>
      budgetCut
        ? busyError("Tandem is still reopening documents.")
        : parseLimitError("parse-time", noun);
    const timer = setTimeout(() => finish(timeout()), limits.timeLimitMs);
    w.postMessage(request);
  });
}

/**
 * Read a `.pmd` in the worker, always: its structure is untrusted, so even a
 * small file never parses on the main thread. Resolves with the payload's JSON.
 */
export function loadPmdInWorker(
  text: string,
  maxBlocks: number,
  limits: Partial<ParseLimits> = {},
  asBefore8 = false,
): Promise<string> {
  const merged = { ...DEFAULT_LIMITS, ...limits };
  return enqueue(text.length, merged, (limits, budgetCut) =>
    runInWorker(
      { kind: "pmd-load", text, maxBlocks, asBefore8, ...wire(limits) },
      limits,
      budgetCut,
      "Portable Markdown file",
    ),
  );
}

/** A `.pmd`'s unsaved-edits backup as a file its reader takes (`pmd/backup.ts`), which parses it. */
export function backupAsPmdInWorker(
  text: string,
  limits: Partial<ParseLimits> = {},
): Promise<string> {
  const merged = { ...DEFAULT_LIMITS, ...limits };
  return enqueue(text.length, merged, (limits, budgetCut) =>
    runInWorker({ kind: "pmd-backup", text, ...wire(limits) }, limits, budgetCut, "backup"),
  );
}

/**
 * Read what the editor draws from a `.pmd`'s non-body sections, in the worker
 * (the file is untrusted structure). The body is not parsed. Resolves with
 * `PmdViewPayload` (the view and its image assets' base64) as JSON.
 */
export function readPmdViewInWorker(
  text: string,
  limits: Partial<ParseLimits> = {},
): Promise<string> {
  const merged = { ...DEFAULT_LIMITS, ...limits };
  return enqueue(text.length, merged, (limits, budgetCut) =>
    runInWorker(
      { kind: "pmd-view", text, ...wire(limits) },
      limits,
      budgetCut,
      "Portable Markdown file",
    ),
  );
}

/**
 * List a `.pmd`'s comments in the worker, placed in the edited tree the caller
 * holds. Resolves with `FileComments` as JSON.
 */
export function listPmdCommentsInWorker(
  text: string,
  editedJson: string,
  limits: Partial<ParseLimits> = {},
): Promise<string> {
  const merged = { ...DEFAULT_LIMITS, ...limits };
  return enqueue(text.length + editedJson.length, merged, (limits, budgetCut) =>
    runInWorker(
      { kind: "pmd-comments", text, editedJson, ...wire(limits) },
      limits,
      budgetCut,
      "Portable Markdown file",
    ),
  );
}

/** Most comments (replies included) a `.pmd` save will remap. */
export const MAX_PMD_SAVE_COMMENTS = 2000;

const sizeOf = (comments: CommentsOut | undefined) =>
  comments?.put.reduce((n, c) => n + c.text.length + (c.suggestion?.length ?? 0), 0) ?? 0;

const sizeOfAnswers = (kept: readonly FormAnswer[]) =>
  kept.reduce((n, [name, value]) => n + name.length + value.length, 0);

/**
 * Merge an edited body into the disk file in the worker, always (a stranger's
 * file sets the cost), and Tandem's `comments` after it. Charged for all of
 * them. Resolves with the payload's JSON.
 */
export function savePmdInWorker(
  diskText: string,
  editedJson: string,
  comments?: CommentsOut,
  kept: readonly FormAnswer[] = [],
  limits: Partial<ParseLimits> = {},
): Promise<string> {
  const merged = { ...DEFAULT_LIMITS, ...limits };
  const size = diskText.length + editedJson.length + sizeOf(comments) + sizeOfAnswers(kept);
  return enqueue(size, merged, (limits, budgetCut) =>
    runInWorker(
      {
        kind: "pmd-save",
        diskText,
        editedJson,
        maxComments: MAX_PMD_SAVE_COMMENTS,
        ...(comments ? { comments } : {}),
        ...(kept.length > 0 ? { kept } : {}),
        ...wire(limits),
      },
      limits,
      budgetCut,
      "Portable Markdown file",
    ),
  );
}

/**
 * Write a `.pmd` on disk and the edited document out as comparable text, in the
 * worker (a stranger's file sets the cost). Resolves with `PmdComparePayload`
 * as JSON, or null when `wanted`, asked as its turn comes, says no.
 */
export function comparePmdInWorker(
  diskText: string,
  editedJson: string,
  {
    maxBlocks,
    maxSideChars,
    wanted,
  }: { maxBlocks: number; maxSideChars: number; wanted: () => boolean },
  limits: Partial<ParseLimits> = {},
): Promise<string | null> {
  const merged = { ...DEFAULT_LIMITS, ...limits };
  return enqueue<string | null>(
    diskText.length + editedJson.length,
    merged,
    (limits, budgetCut) => {
      if (!wanted()) return Promise.resolve(null);
      return runInWorker(
        { kind: "pmd-compare", diskText, editedJson, maxBlocks, maxSideChars, ...wire(limits) },
        limits,
        budgetCut,
        "Portable Markdown file",
      );
    },
  );
}

/**
 * A session can hold an over-limit document, so its text needs more heap and
 * time than a file under `MAX_FILE_SIZE` does. Measured: a 50 MB document of
 * 100-character paragraphs (74 MB of state) took 1.7 GB and 18 s.
 */
const SESSION_TEXT_HEAP_LIMIT_MB = 3072;
const SESSION_TEXT_TIME_LIMIT_MS = 60_000;

/**
 * Write a saved session's document out as the text a backup of its unsaved
 * edits would hold (#2619). Beside the parse queue, not in it: it can take a
 * minute, and every open of a large file would wait behind it. One at a time,
 * whoever asks.
 *
 * `blocksRestore`: the caller is an open, which boot restore waits for, so
 * during a restore the wait and the run together get only what is left of its
 * budget. A rescue in the background is not cut short.
 */
export function readSessionTextInWorker(
  ydocState: string,
  format: string,
  limits: Partial<ParseLimits> = {},
  { blocksRestore = false } = {},
): Promise<string> {
  if (isShuttingDown()) return Promise.reject(busyError("Tandem is shutting down."));
  const merged = {
    ...DEFAULT_LIMITS,
    heapLimitMb: SESSION_TEXT_HEAP_LIMIT_MB,
    timeLimitMs: SESSION_TEXT_TIME_LIMIT_MS,
    ...limits,
  };
  const deadline = Date.now() + (blocksRestore ? restoreBudgetLeft() : Number.POSITIVE_INFINITY);
  const outOfBudget = () => busyError("Tandem is still reopening documents.");
  const job = sessionTail.then(() => {
    if (isShuttingDown()) throw busyError("Tandem is shutting down.");
    const left = deadline - Date.now();
    if (left <= 0) throw outOfBudget();
    return runInWorker(
      { kind: "session-text", ydocState, format, ...wire(merged) },
      { ...merged, timeLimitMs: Math.min(merged.timeLimitMs, left) },
      left < merged.timeLimitMs,
      "saved session",
    );
  });
  sessionTail = job.then(
    () => undefined,
    () => undefined,
  );
  if (deadline === Number.POSITIVE_INFINITY) return job;
  // The wait for the job in front counts too.
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(outOfBudget()), Math.max(0, deadline - Date.now()));
    job.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/** Stop the running workers at shutdown; queued parses refuse once `isShuttingDown()`. */
export async function shutdownMarkdownParser(): Promise<void> {
  await Promise.all([...running].map((w) => w.terminate()));
}
