/**
 * Record a saved `.pmd`'s page layout again (`pmd/record-layout.ts`) in a
 * worker of its own, one save at a time.
 *
 * Not the pages worker: a save would wait behind a page view that is laying
 * out, and that worker dies with whatever it was doing when a layout runs over
 * its time. Not the parse queue either: every open and save goes through it.
 */
import { MAX_FILE_SIZE } from "../../shared/constants.js";
import { deathOf, endWorker, engineModule, PmdPagesError, spawnPagesWorker } from "./pmd-pages.js";
import type { PagesReply, PagesRequest } from "./pmd-pages-worker.js";

/** From the save asking to its answer, waiting for another save's turn included. */
export const RECORD_TIME_LIMIT_MS = 10_000;

export type RecordOutcome =
  | { ok: true; text: string }
  /** `busy`: the time went on waiting for other saves. */
  | { ok: false; reason: PmdPagesError["failure"] | "busy" };

let last: Promise<unknown> = Promise.resolve();

/** `text`, a whole file with no layout section, with its layout recorded. Never rejects. */
export function recordPmdLayout(text: string): Promise<RecordOutcome> {
  const until = Date.now() + RECORD_TIME_LIMIT_MS;
  const job = last.then(() => run(text, until)).catch(failure);
  // Not the job itself, which would keep the file's text alive until the next.
  last = job.then(() => undefined);
  return job;
}

function failure(err: unknown): RecordOutcome {
  if (err instanceof PmdPagesError) return { ok: false, reason: err.failure };
  console.error("[Save] recording the page layout failed:", err);
  return { ok: false, reason: "crashed" };
}

async function run(text: string, until: number): Promise<RecordOutcome> {
  const { module } = await engineModule();
  const left = until - Date.now();
  if (left < RECORD_TIME_LIMIT_MS / 2) return { ok: false, reason: "busy" };
  const w = spawnPagesWorker();
  try {
    const reply = await new Promise<PagesReply>((resolve, reject) => {
      const crashed = (err: unknown) => reject(deathOf(err));
      const timer = setTimeout(() => reject(new PmdPagesError("time")), left);
      w.once("error", crashed);
      w.once("messageerror", crashed);
      w.once("exit", (code) => {
        clearTimeout(timer);
        crashed(code);
      });
      w.on("message", (r: PagesReply) => {
        clearTimeout(timer);
        resolve(r);
      });
      const request: PagesRequest = {
        id: 1,
        kind: "record",
        module,
        text,
        maxBytes: MAX_FILE_SIZE,
      };
      w.postMessage(request);
    });
    if (!reply.ok) return { ok: false, reason: reply.failure };
    return reply.text === undefined
      ? { ok: false, reason: "crashed" }
      : { ok: true, text: reply.text };
  } finally {
    void endWorker(w);
  }
}
