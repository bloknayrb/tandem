/**
 * Export an open `.pmd` as a PDF (`GET /api/pmd/pdf`): the text a save would
 * write now, laid out and drawn by the engine (`pmd_pdf`), then checked by
 * `pmd/pdf-check.ts`, all in a worker of its own (`pmd-pages-worker.ts`, job
 * `pdf`).
 *
 * Its own worker, not the pages worker: an export that runs out of time would
 * otherwise stop that worker and drop every tab's kept pages. One export runs
 * at a time, since each worker may take its heap and the engine's memory; a
 * second answers `busy` at once rather than queueing.
 */

import { MAX_FILE_SIZE } from "../../shared/constants.js";
import { MAX_PMD_SAVE_COMMENTS } from "./md-parse.js";
import type { FormAnswer } from "./pmd/form-answers.js";
import {
  deathOf,
  endWorker,
  engineModule,
  LAYOUT_TIME_LIMIT_MS,
  PmdPagesError,
  spawnPagesWorker,
} from "./pmd-pages.js";
import type { PagesReply, PagesRequest } from "./pmd-pages-worker.js";

export type PdfOutcome =
  | { ok: true; pdf: Uint8Array }
  /** `links`: up to three targets a PDF from Tandem may not link to. */
  | { ok: false; reason: PmdPagesError["failure"] | "busy"; links?: string[] };

let running = false;

/** The PDF of `diskText` merged with the editor's tree. Never rejects. */
export async function exportPmdPdf(
  diskText: string,
  editedJson: string,
  kept?: readonly FormAnswer[],
): Promise<PdfOutcome> {
  if (running) return { ok: false, reason: "busy" };
  running = true;
  try {
    return await run(diskText, editedJson, kept);
  } catch (err) {
    if (err instanceof PmdPagesError) return { ok: false, reason: err.failure };
    console.error("[PMD] the PDF export failed:", err);
    return { ok: false, reason: "crashed" };
  } finally {
    running = false;
  }
}

async function run(
  diskText: string,
  editedJson: string,
  kept?: readonly FormAnswer[],
): Promise<PdfOutcome> {
  const { module } = await engineModule();
  const w = spawnPagesWorker();
  try {
    const reply = await new Promise<PagesReply>((resolve, reject) => {
      const timer = setTimeout(() => reject(new PmdPagesError("time")), LAYOUT_TIME_LIMIT_MS);
      const crashed = (err: unknown) => {
        clearTimeout(timer);
        reject(deathOf(err));
      };
      w.once("error", crashed);
      w.once("messageerror", crashed);
      w.once("exit", crashed);
      w.on("message", (r: PagesReply) => {
        clearTimeout(timer);
        resolve(r);
      });
      const request: PagesRequest = {
        id: 1,
        kind: "pdf",
        module,
        diskText,
        editedJson,
        kept,
        maxComments: MAX_PMD_SAVE_COMMENTS,
        maxBytes: MAX_FILE_SIZE,
      };
      w.postMessage(request);
    });
    if (!reply.ok)
      return { ok: false, reason: reply.failure, ...(reply.links ? { links: reply.links } : {}) };
    return reply.pdf instanceof Uint8Array
      ? { ok: true, pdf: reply.pdf }
      : { ok: false, reason: "crashed" };
  } finally {
    void endWorker(w);
  }
}
