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
 *    worker, so concurrent parses would multiply it; the queue holds the rest
 *    (`MAX_QUEUED_PARSES`, then `PARSE_BUSY`). A pathological file holds the
 *    slot for up to `PARSE_TIME_LIMIT_MS` and every large md open waits
 *    behind it — availability only, since its author already writes the
 *    user's files.
 *  - **`resourceLimits` is not enough on its own.** A process-wide
 *    `--max-old-space-size` (NODE_OPTIONS or argv) overrides it — measured:
 *    the worker's heap limit followed the flag. A watchdog polls
 *    `worker.getHeapStatistics()` (Node >= 22.16) and terminates past the
 *    same budget, so the bound holds either way where that API exists.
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

import { Worker } from "node:worker_threads";
import { isShuttingDown } from "../shutdown-state.js";
import type { MarkdownRoot as Root } from "./markdown.js";
import type { WorkerReply } from "./md-parse-worker.js";
import { mdParser } from "./md-parser.js";
import { stripPositionsAndMeasureDepth } from "./md-tree.js";

/**
 * At or under this many characters the parse runs inline. Small on purpose:
 * emphasis resolution is quadratic within a paragraph, and `*_ ` repeated
 * took 12 s at 32 Ki characters, 3 s at 16 Ki and 0.2 s at 4 Ki.
 */
export const INLINE_PARSE_MAX_CHARS = 4 * 1024;
/** The worker's heap budget: realistic list- and table-heavy files fit up to several MB. */
export const PARSE_HEAP_LIMIT_MB = 2048;
/** Under the desktop app's 30 s sidecar health timeout, since boot restore parses before the bind. */
export const PARSE_TIME_LIMIT_MS = 25_000;
/**
 * Deeper trees are refused, inline or from the worker: `mdastToYDoc` and the
 * other recursive walks on the main thread overflowed at about 600 levels in a
 * cold process (2,000 once the JIT is warm). Real documents nest a few dozen.
 */
export const MAX_TREE_DEPTH = 256;
export const MAX_QUEUED_PARSES = 16;
const WATCHDOG_INTERVAL_MS = 200;

export type ParseLimitReason = "parse-memory" | "parse-time" | "parse-depth" | "block-count";

export interface ParseLimits {
  inlineMaxChars: number;
  heapLimitMb: number;
  timeLimitMs: number;
  maxDepth: number;
}

const DEFAULT_LIMITS: ParseLimits = {
  inlineMaxChars: INLINE_PARSE_MAX_CHARS,
  heapLimitMb: PARSE_HEAP_LIMIT_MB,
  timeLimitMs: PARSE_TIME_LIMIT_MS,
  maxDepth: MAX_TREE_DEPTH,
};

const SHAPE =
  "Files made of very many short lines, list items or table cells take far more room " +
  "than their size on disk, so split it into smaller files.";
const CAUSE: Record<ParseLimitReason, string> = {
  "parse-memory": `reading it needs more than ${PARSE_HEAP_LIMIT_MB / 1024} GB of memory. ${SHAPE}`,
  "parse-time": `reading it took longer than ${PARSE_TIME_LIMIT_MS / 1000} seconds. ${SHAPE}`,
  "parse-depth": `its lists or quotes nest more than ${MAX_TREE_DEPTH} levels deep.`,
  "block-count": `it holds too many blocks to keep in sync. ${SHAPE}`,
};

/** `FILE_TOO_LARGE` (HTTP 413; `FORMAT_ERROR` on `tandem_open`), like every size refusal. */
export function parseLimitError(reason: ParseLimitReason): Error & {
  code: "FILE_TOO_LARGE";
  reason: ParseLimitReason;
} {
  const message =
    `Tandem could not read this Markdown file: ${CAUSE[reason]} ` +
    "If it was already open, it still shows the previous version.";
  return Object.assign(new Error(message), { code: "FILE_TOO_LARGE" as const, reason });
}

/** Parse `text` (already LF-normalized and BOM-stripped) into an mdast tree. */
export function parseMarkdownTree(text: string, limits: Partial<ParseLimits> = {}): Promise<Root> {
  const merged = { ...DEFAULT_LIMITS, ...limits };
  if (text.length <= merged.inlineMaxChars) {
    try {
      const tree = mdParser.parse(text) as Root;
      if (stripPositionsAndMeasureDepth(tree) > merged.maxDepth)
        throw parseLimitError("parse-depth");
      return Promise.resolve(tree);
    } catch (err) {
      // A stack overflow inside the parser itself is the same refusal.
      return Promise.reject(err instanceof RangeError ? parseLimitError("parse-depth") : err);
    }
  }
  if (isShuttingDown()) return Promise.reject(shuttingDownError());
  if (queued >= MAX_QUEUED_PARSES) {
    return Promise.reject(
      Object.assign(new Error("Too many large Markdown files are being opened at once."), {
        code: "PARSE_BUSY",
      }),
    );
  }
  queued++;
  const job = tail.then(() => {
    queued--;
    return isShuttingDown() ? Promise.reject(shuttingDownError()) : parseInWorker(text, merged);
  });
  tail = job.then(
    () => undefined,
    () => undefined,
  );
  return job;
}

function shuttingDownError(): Error {
  return Object.assign(new Error("Tandem is shutting down."), { code: "PARSE_BUSY" });
}

let tail: Promise<void> = Promise.resolve();
let queued = 0;
let current: Worker | null = null;

function workerSource(): { url: URL; execArgv?: string[] } {
  // From source this module is `src/server/file-io/md-parse.ts`; bundled, it is
  // inlined into `dist/server/index.js`, so the relative paths differ.
  return import.meta.url.endsWith(".ts")
    ? { url: new URL("./md-parse-worker.ts", import.meta.url), execArgv: ["--import", "tsx"] }
    : { url: new URL("./file-io/md-parse-worker.js", import.meta.url) };
}

function parseInWorker(text: string, limits: ParseLimits): Promise<Root> {
  return new Promise((resolve, reject) => {
    const { url, execArgv } = workerSource();
    const w = new Worker(url, {
      ...(execArgv ? { execArgv } : {}),
      resourceLimits: { maxOldGenerationSizeMb: limits.heapLimitMb },
      stdout: true,
      stderr: true,
    });
    current = w;
    let settled = false;
    const finish = (err: Error | null, tree?: Root) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(watchdog);
      if (current === w) current = null;
      w.stdout.unpipe(process.stderr);
      w.stderr.unpipe(process.stderr);
      void w.terminate();
      if (err) reject(err);
      else resolve(tree as Root);
    };
    // Every listener before the first await or postMessage (see header).
    w.on("message", (reply: WorkerReply) => {
      if (!reply.ok) return finish(parseLimitError("parse-depth"));
      try {
        finish(null, JSON.parse(reply.json) as Root);
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });
    w.on("messageerror", (err) => finish(err));
    w.on("error", (err: Error & { code?: string }) => {
      if (err.code === "ERR_WORKER_OUT_OF_MEMORY") finish(parseLimitError("parse-memory"));
      else finish(err.name === "RangeError" ? parseLimitError("parse-depth") : err);
    });
    w.on("exit", (code) =>
      finish(new Error(`The Markdown parse worker exited (code ${code}) before answering.`)),
    );
    w.stdout.pipe(process.stderr, { end: false });
    w.stderr.pipe(process.stderr, { end: false });
    const timer = setTimeout(() => finish(parseLimitError("parse-time")), limits.timeLimitMs);
    const watchdog = setInterval(() => {
      if (typeof w.getHeapStatistics !== "function") return;
      w.getHeapStatistics().then(
        (h) => {
          if (h.used_heap_size > limits.heapLimitMb * 1024 * 1024) {
            finish(parseLimitError("parse-memory"));
          }
        },
        () => undefined,
      );
    }, WATCHDOG_INTERVAL_MS);
    w.postMessage({ text, maxDepth: limits.maxDepth });
  });
}

/** Stop any running parse at shutdown; queued parses refuse once `isShuttingDown()`. */
export async function shutdownMarkdownParser(): Promise<void> {
  const w = current;
  current = null;
  if (w) await w.terminate();
}
