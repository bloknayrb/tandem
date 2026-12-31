/**
 * Make a new `.pmd` from a Markdown document: read it, fetch the pictures it
 * names, write the file, and lay it out once to see that it has pages.
 *
 * All in a pages worker of its own, so a long document holds up neither the
 * parse queue, where every open and save waits, nor the pages worker, whose
 * kept pages a time-out would drop. One is made at a time and the newest wins:
 * the window asks again whenever a choice in it changes, and an answer to the
 * old choice is of no use to it.
 *
 * Nothing is written to disk here, and nothing of the document is logged.
 */
import type { Worker } from "node:worker_threads";
import { MAX_FILE_SIZE } from "../../shared/constants.js";
import type { CopyReport, PageSize } from "../../shared/pmd/copy.js";
import { MAX_TREE_DEPTH, PARSE_HEAP_LIMIT_MB, PARSE_TIME_LIMIT_MS } from "./md-parse.js";
import type { PmdLayoutInfo } from "./pmd/layout-engine.js";
import type { CopyPicture } from "./pmd/new-file/write.js";
import {
  deathOf,
  endWorker,
  engineModule,
  LAYOUT_TIME_LIMIT_MS,
  PmdPagesError,
  spawnPagesWorker,
} from "./pmd-pages.js";
import type { PagesReply, PagesRequest } from "./pmd-pages-worker.js";

/** For each half, reading and writing; as long as the parse worker gives a file. */
export const COPY_TIME_LIMIT_MS = PARSE_TIME_LIMIT_MS;

export interface CopySource {
  /** As a save would write it now: LF line ends and no byte-order mark. */
  markdown: string;
  /** The document's name without its extension, for a file with no title. */
  name: string;
  pageSize: PageSize;
  /** Each address answered once. Not timed here; `signal` says the copy ended and no answer is wanted. */
  readPictures(urls: string[], signal: AbortSignal): Promise<CopyPicture[]>;
}

export type CopyOutcome =
  | {
      ok: true;
      text: string;
      report: CopyReport;
      /** How it lays out, or why that isn't known; the file is good either way. */
      pages: PmdLayoutInfo | { unknown: PmdPagesError["failure"] };
    }
  | { ok: false; reason: PmdPagesError["failure"] | "superseded" };

type Answer = Extract<PagesReply, { ok: true }>;

/** One job at a time on a worker of its own. */
class CopyWorker {
  // It reads Markdown too, which takes more room than laying out.
  readonly #w: Worker = spawnPagesWorker(PARSE_HEAP_LIMIT_MB);
  #waiting: { resolve(r: PagesReply): void; reject(err: unknown): void } | null = null;
  /** Set once, by whatever ended it first. */
  #dead: unknown = null;
  #end!: (why: unknown) => void;
  readonly #over = new AbortController();
  /** Aborted when the worker ends. */
  readonly over = this.#over.signal;
  /** Rejects when the worker ends, for a wait on anything but the worker. */
  readonly ended = new Promise<never>((_, reject) => {
    this.#end = reject;
  });

  constructor() {
    this.ended.catch(() => {});
    this.#w.once("error", (err) => this.end(deathOf(err)));
    this.#w.once("messageerror", (err) => this.end(deathOf(err)));
    this.#w.once("exit", (code) => this.end(deathOf(code)));
    this.#w.on("message", (r: PagesReply) => this.#waiting?.resolve(r));
  }

  async ask(request: DistributiveOmit<PagesRequest, "id">, limitMs: number): Promise<Answer> {
    if (this.#dead) throw this.#dead;
    const timer = setTimeout(() => this.end(new PmdPagesError("time")), limitMs);
    try {
      const reply = await new Promise<PagesReply>((resolve, reject) => {
        this.#waiting = { resolve, reject };
        this.#w.postMessage({ ...request, id: 1 });
      });
      if (!reply.ok) throw new PmdPagesError(reply.failure);
      return reply;
    } finally {
      clearTimeout(timer);
      this.#waiting = null;
    }
  }

  end(why: unknown): void {
    if (this.#dead) return;
    this.#dead = why;
    this.#waiting?.reject(why);
    this.#end(why);
    this.#over.abort();
    void endWorker(this.#w);
  }
}

type DistributiveOmit<T, K extends string> = T extends unknown ? Omit<T, K> : never;

class Superseded extends Error {}

let running: CopyWorker | null = null;

/** End the copy being made, if there is one: it answers `superseded`. */
export function cancelCopy(): void {
  running?.end(new Superseded());
}

/** Never rejects. Ends the copy being made, if there is one. */
export async function makeCopy(source: CopySource): Promise<CopyOutcome> {
  cancelCopy();
  let worker: CopyWorker | null = null;
  try {
    worker = running = new CopyWorker();
    return await make(worker, source);
  } catch (err) {
    if (err instanceof Superseded) return { ok: false, reason: "superseded" };
    if (err instanceof PmdPagesError) return { ok: false, reason: err.failure };
    console.error("[PMD] making a copy failed:", err instanceof Error ? err.name : "unknown");
    return { ok: false, reason: "crashed" };
  } finally {
    worker?.end(new Superseded());
    if (running === worker) running = null;
  }
}

async function make(worker: CopyWorker, source: CopySource): Promise<CopyOutcome> {
  const { markdown, name, pageSize } = source;
  const read = await worker.ask(
    { kind: "new-read", markdown, name, maxDepth: MAX_TREE_DEPTH },
    COPY_TIME_LIMIT_MS,
  );
  const urls = read.pictures ?? [];
  const pictures =
    urls.length > 0
      ? await Promise.race([worker.ended, source.readPictures(urls, worker.over)])
      : [];
  const { copy } = await worker.ask(
    { kind: "new-write", pictures, pageSize, maxBytes: MAX_FILE_SIZE },
    COPY_TIME_LIMIT_MS,
  );
  if (!copy) throw new PmdPagesError("crashed");
  return { ok: true, ...copy, pages: await layOut(worker, copy.text) };
}

async function layOut(
  worker: CopyWorker,
  text: string,
): Promise<PmdLayoutInfo | { unknown: PmdPagesError["failure"] }> {
  try {
    const { module } = await engineModule();
    await worker.ask({ kind: "init", module }, LAYOUT_TIME_LIMIT_MS);
    const { laidOut } = await worker.ask(
      { kind: "layout", key: "copy", text },
      LAYOUT_TIME_LIMIT_MS,
    );
    return laidOut ? laidOut.info : { unknown: "crashed" };
  } catch (err) {
    if (err instanceof Superseded) throw err;
    return { unknown: err instanceof PmdPagesError ? err.failure : "unavailable" };
  }
}
