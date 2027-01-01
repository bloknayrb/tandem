/**
 * Real pages for `.pmd` files (pmd-render page-layout plan): the main-thread
 * side of the pages worker (`pmd-pages-worker.ts`).
 *
 *  - **Its own worker, not the parse queue.** The parse pool runs one job at a
 *    time and every `.pmd` open and save goes through it; a layout there would
 *    hold up a Save. This worker lives on between requests and keeps the last
 *    laid-out files, so drawing the page in view does not lay the file out again.
 *  - **The module is checked and compiled once**, on the main thread: its bytes
 *    must hash to `pin.json`'s `sha256`, and the compiled module is posted to
 *    the worker, which makes a fresh instance for each file.
 *  - **Memory.** The module's own memory has a hard cap (`pin.json`
 *    `maxMemoryBytes`) per file, and the worker keeps `MAX_KEPT` files; the
 *    worker's heap limit (`bounded-worker.ts`) does not count wasm memory. The
 *    long-lived worker's heap is watched only while it has a job, so an idle
 *    app does not poll. A layout that ran out of memory in a new worker is
 *    `too-large`, the file's own failure: `crashed` has the window ask again.
 *  - **Unsaved edits** are laid out from the merge a save would write
 *    (`layOutLive`), run in this worker beside the layout, so a page view that
 *    follows typing never queues ahead of a Save. The source view's check does
 *    use that queue, for the few problems an apply corrects (`mends`,
 *    `documents/pmd-source.ts`).
 *  - **Time.** A request past its limit terminates the worker, which drops every
 *    kept file; the next request starts a new one.
 *  - **stdout is reserved (Critical Rule 3).** The worker's streams are piped to
 *    `process.stderr`.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Worker } from "node:worker_threads";
import { MAX_FILE_SIZE } from "../../shared/constants.js";
import type { SourceCheck } from "../../shared/pmd/source-check.js";
import { type HeapWatch, isOutOfMemory, startBoundedWorker } from "./bounded-worker.js";
import { MAX_PMD_SAVE_COMMENTS } from "./md-parse.js";
import type { EditorBlocks } from "./pmd/block-runs.js";
import type { FontSource } from "./pmd/font-assets.js";
import type { FormAnswer } from "./pmd/form-answers.js";
import { pagesKey, type WasmModule, wasm } from "./pmd/layout-engine.js";
import { workerReadsFonts } from "./pmd-fonts-offered.js";
import { inputId, unlessTimedOut } from "./pmd-pages-timeouts.js";
import type {
  LaidOut,
  PageHits,
  PagesFailure,
  PagesReply,
  PagesRequest,
  RunsAnswer,
} from "./pmd-pages-worker.js";

export const LAYOUT_TIME_LIMIT_MS = 15_000;
export const PAGE_TIME_LIMIT_MS = 5_000;
/**
 * The live merge (`layOutLive`) parses and remaps the whole file in the worker.
 * With the headroom a worker is refused at 1.5 GB; the pages worker, a PDF
 * export and a recorded layout can each run one at the same time.
 */
const HEAP_LIMIT_MB = 1024;

export class PmdPagesError extends Error {
  constructor(readonly failure: PagesFailure | "time" | "crashed" | "unavailable") {
    super(`pmd pages: ${failure}`);
    this.name = "PmdPagesError";
  }
}

/** Where the vendored module lives: beside this file's bundle, or in `vendor/` from source. */
function engineDir(): URL {
  return import.meta.url.endsWith(".ts")
    ? new URL("../../../vendor/pmd-web/", import.meta.url)
    : new URL("./pmd-web/", import.meta.url);
}

function workerSource(): { url: URL; execArgv?: string[] } {
  return import.meta.url.endsWith(".ts")
    ? { url: new URL("./pmd-pages-worker.ts", import.meta.url), execArgv: ["--import", "tsx"] }
    : { url: new URL("./file-io/pmd-pages-worker.js", import.meta.url) };
}

/** Every running worker of this bundle, the one-shot ones (`pmd-record.ts`) included. */
const running = new Set<Worker>();

function newPagesWorker(heapLimitMb: number): { w: Worker; watch: HeapWatch } {
  const { url, execArgv } = workerSource();
  const { worker: w, watch } = startBoundedWorker(url, { heapLimitMb, execArgv });
  running.add(w);
  w.once("exit", () => running.delete(w));
  w.stdout.pipe(process.stderr, { end: false });
  w.stderr.pipe(process.stderr, { end: false });
  return { w, watch };
}

/**
 * A new worker on the pages bundle, for one job: its heap is watched until it
 * exits, and its streams go to stderr. End it with `endWorker`.
 */
export function spawnPagesWorker(heapLimitMb = HEAP_LIMIT_MB): Worker {
  return newPagesWorker(heapLimitMb).w;
}

/** Why a worker that died of `err` could not do a whole-file job (a layout, a record, a PDF). */
export function deathOf(err: unknown): PmdPagesError {
  return new PmdPagesError(isOutOfMemory(err) ? "too-large" : "crashed");
}

export function endWorker(w: Worker): Promise<number> {
  w.stdout.unpipe(process.stderr);
  w.stderr.unpipe(process.stderr);
  return w.terminate();
}

let compiled: Promise<{ module: WasmModule; sha256: string }> | null = null;

/** The vendored module, checked against its pin and compiled once. */
export function engineModule(): Promise<{ module: WasmModule; sha256: string }> {
  compiled ??= (async () => {
    const dir = engineDir();
    const pin = JSON.parse(readFileSync(fileURLToPath(new URL("pin.json", dir)), "utf8")) as {
      sha256: string;
    };
    const bytes = readFileSync(fileURLToPath(new URL("pmd.wasm", dir)));
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (sha256 !== pin.sha256) throw new PmdPagesError("unavailable");
    const module = await wasm.compile(bytes);
    if (wasm.Module.imports(module).length !== 0) throw new PmdPagesError("unavailable");
    return { module, sha256 };
  })();
  compiled.catch(() => {
    compiled = null;
  });
  return compiled;
}

type Pending = {
  /** The worker has been given one whole file, so running out of memory is that file's doing. */
  onlyFile: boolean;
  resolve: (reply: PagesReply) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
};

let worker: Worker | null = null;
let heapWatch: HeapWatch | null = null;
/** How many whole files `worker` has been given: they share its heap with what each left. */
let filesGiven = 0;
let ready: Promise<Worker> | null = null;
let nextId = 1;
const pending = new Map<number, Pending>();

function failAll(err: Error): void {
  for (const p of pending.values()) {
    clearTimeout(p.timer);
    p.reject(err);
  }
  pending.clear();
}

function stopWorker(err: Error): void {
  const w = worker;
  worker = null;
  heapWatch = null;
  ready = null;
  failAll(err);
  if (w) {
    void endWorker(w);
  }
}

function start(): Promise<Worker> {
  ready ??= engineModule().then(({ module }) => {
    const { w, watch } = newPagesWorker(HEAP_LIMIT_MB);
    worker = w;
    heapWatch = watch;
    filesGiven = 0;
    w.on("message", (reply: PagesReply) => {
      const p = pending.get(reply.id);
      if (!p) return;
      watch.stop();
      pending.delete(reply.id);
      clearTimeout(p.timer);
      p.resolve(reply);
    });
    const crashed = (err: unknown) => {
      if (worker !== w) return;
      // After a second file, a job can run out on what another one left in the
      // heap. That is `crashed`: the window asks again, and a new worker settles it.
      const [job] = pending.values(); // `send` posts one at a time.
      stopWorker(job?.onlyFile ? deathOf(err) : new PmdPagesError("crashed"));
    };
    w.on("error", crashed);
    w.on("messageerror", crashed);
    w.on("exit", crashed);
    w.unref();
    // A start past the limit (a cold disk, a busy computer) is the worker's
    // trouble, not the file's: "unavailable" is asked again, "time" is not.
    return send(w, { kind: "init", module, fonts: workerReadsFonts() }, LAYOUT_TIME_LIMIT_MS).then(
      () => w,
      (err: unknown) => {
        throw err instanceof PmdPagesError && err.failure === "time"
          ? new PmdPagesError("unavailable")
          : err;
      },
    );
  });
  ready.catch(() => {
    ready = null;
  });
  return ready;
}

type Body = PagesRequest extends infer R ? (R extends PagesRequest ? Omit<R, "id"> : never) : never;

/** The last job handed to `send`; each one waits for the one before it. */
let tail: Promise<unknown> = Promise.resolve();

/**
 * Hand `body` to the worker once every earlier job has been answered, so its
 * time limit counts only its own work: the worker runs one job at a time, and
 * a page waiting behind a long layout must not be timed out for that wait
 * (which would end the worker and report the layout as the file's failure).
 */
function send(w: Worker, body: Body, limitMs: number): Promise<PagesReply> {
  const run = tail.then(() => post(w, body, limitMs));
  tail = run.catch(() => undefined);
  return run;
}

function post(w: Worker, body: Body, limitMs: number): Promise<PagesReply> {
  // The worker ended while this job waited: say so rather than time out.
  if (worker !== w) return Promise.reject(new PmdPagesError("unavailable"));
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new PmdPagesError("time"));
      // A runaway layout holds the worker: end it, and every kept file with it.
      if (worker === w) stopWorker(new PmdPagesError("time"));
    }, limitMs);
    if (body.kind === "layout" || body.kind === "live" || body.kind === "check") filesGiven++;
    pending.set(id, { onlyFile: filesGiven === 1, resolve, reject, timer });
    heapWatch?.start();
    w.postMessage({ ...body, id });
  });
}

async function ask(body: Body, limitMs: number): Promise<PagesReply & { ok: true }> {
  const reply = await send(await start(), body, limitMs);
  if (!reply.ok) throw new PmdPagesError(reply.failure);
  return reply;
}

/** A layout job, refused at once if the same input ran out of time lately. */
function timeLimited<T>(id: () => string, job: () => Promise<T>): Promise<T> {
  return unlessTimedOut(
    id,
    job,
    () => new PmdPagesError("time"),
    (err) => err instanceof PmdPagesError && err.failure === "time",
  );
}

/** The key a file's layout is kept under (`pagesKey`). */
export async function layoutKey(text: string): Promise<string> {
  const { sha256 } = await engineModule();
  return pagesKey(text, sha256.slice(0, 16));
}

/** Lay `text` out and keep it under `key` for drawing. */
export async function layOut(key: string, text: string): Promise<LaidOut> {
  const reply = await timeLimited(
    () => inputId("layout", key),
    () => ask({ kind: "layout", key, text }, LAYOUT_TIME_LIMIT_MS),
  );
  if (!reply.laidOut) throw new PmdPagesError("crashed");
  return reply.laidOut;
}

/**
 * Lay out the text a save would write now from `diskText` and the editor's
 * tree, with the form answers `kept` by earlier ones, and keep it under the
 * key that text hashes to (returned).
 */
export async function layOutLive(
  diskText: string,
  editedJson: string,
  hits: boolean,
  runs?: { token: string; editor: EditorBlocks; drop?: string },
  kept?: readonly FormAnswer[],
): Promise<{ key: string; laidOut: LaidOut }> {
  const { sha256 } = await engineModule();
  // Hashed only when a time-out is on record or this one runs out of time.
  const id = () =>
    inputId("live", sha256, diskText, editedJson, JSON.stringify(kept ?? []), String(hits));
  const reply = await timeLimited(id, () =>
    ask(
      {
        kind: "live",
        diskText,
        editedJson,
        moduleTag: sha256.slice(0, 16),
        maxComments: MAX_PMD_SAVE_COMMENTS,
        maxBytes: MAX_FILE_SIZE,
        kept,
        hits,
        ...(runs && hits ? { runs } : {}),
      },
      LAYOUT_TIME_LIMIT_MS,
    ),
  );
  if (!reply.laidOut || typeof reply.key !== "string") throw new PmdPagesError("crashed");
  return { key: reply.key, laidOut: reply.laidOut };
}

/**
 * What stops the file `diskText` from having pages with `body` as its body
 * (the source view's text). Its time-outs are remembered for the open document
 * `id`, not for the text: that is another at every pause in the typing, and each
 * time-out takes the worker and its layouts with it.
 */
export async function checkSource(
  id: string,
  diskText: string,
  body: string,
  kept: readonly FormAnswer[],
): Promise<SourceCheck> {
  const reply = await timeLimited(
    () => inputId("check", id),
    () =>
      ask({ kind: "check", diskText, body, kept, maxBytes: MAX_FILE_SIZE }, LAYOUT_TIME_LIMIT_MS),
  );
  if (!reply.check) throw new PmdPagesError("crashed");
  return reply.check;
}

/** Page `index` of the file kept under `key`, as checked SVG; `gone` when it was not kept. */
export async function drawPage(
  key: string,
  index: number,
): Promise<{ svg: string; hits?: PageHits }> {
  const reply = await ask({ kind: "page", key, index }, PAGE_TIME_LIMIT_MS);
  if (typeof reply.svg !== "string") throw new PmdPagesError("crashed");
  return { svg: reply.svg, ...(reply.hits ? { hits: reply.hits } : {}) };
}

/**
 * Page `index` of the live layout `key` without the words of the blocks
 * `without` names, from the runs kept under `token` (plan step 2): `removed`
 * null when the page could not be stripped and is drawn whole. `gone` when
 * the worker no longer holds the layout or the token's runs,
 * `unknown-block` for an ordinal those runs do not hold.
 */
export async function drawPageWithout(
  key: string,
  token: string,
  index: number,
  without: number[],
): Promise<{ svg: string; hits?: PageHits; removed: number[] | null }> {
  const reply = await ask({ kind: "page-without", key, token, index, without }, PAGE_TIME_LIMIT_MS);
  if (typeof reply.svg !== "string" || reply.removed === undefined)
    throw new PmdPagesError("crashed");
  return { svg: reply.svg, removed: reply.removed, ...(reply.hits ? { hits: reply.hits } : {}) };
}

/**
 * The font assets of the layout kept under `key` (`pmd/font-assets.ts`), or
 * only their set's hash when it is `have`; `gone` when it was not kept. Plain
 * JavaScript in the worker, never the engine.
 */
export async function fontsSource(key: string, have: string): Promise<FontSource> {
  const reply = await ask({ kind: "fonts-source", key, have }, PAGE_TIME_LIMIT_MS);
  if (!reply.source) throw new PmdPagesError("crashed");
  return reply.source;
}

/**
 * Pages `from` to `from + count - 1` of the runs the live job kept under
 * `token` for the layout `key`; `gone` when the worker no longer holds them.
 * No parse and no engine: a slice of what the layout matched.
 */
export async function layoutRuns(
  token: string,
  key: string,
  from: number,
  count: number,
): Promise<RunsAnswer> {
  const reply = await ask({ kind: "runs", token, key, from, count }, PAGE_TIME_LIMIT_MS);
  if (!reply.runs) throw new PmdPagesError("crashed");
  return reply.runs;
}

/** Forget the file kept under `key` (its tab closed, or the file changed). */
export function dropPages(key: string): void {
  const w = worker;
  if (w) void send(w, { kind: "drop", key }, PAGE_TIME_LIMIT_MS).catch(() => undefined);
}

/** Stop the workers at shutdown. A save whose layout was being recorded goes on without it. */
export async function shutdownPmdPages(): Promise<void> {
  const all = [...running];
  stopWorker(new PmdPagesError("unavailable"));
  await Promise.all(all.map(endWorker));
}
