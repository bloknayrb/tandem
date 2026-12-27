import type { Request, Response } from "express";
import { runsOffered } from "../../file-io/pmd-fonts-offered.js";
import { layoutRuns, PmdPagesError } from "../../file-io/pmd-pages.js";
import type { OwnWindowPolicy } from "../../models/own-window.js";
import {
  failed,
  front,
  layOutLiveAgain,
  layOutOnce,
  liveLayout,
  stale,
  underConflict,
} from "./pmd-pages.js";

/**
 * GET /api/pmd/runs?documentId=&key=&from=&count= — where each word of the
 * document's live layout `key` sits, matched to the editor's own text of its
 * block (ADR-063 rules 1 and 3; page-editing plan step 1): `{ key, faces,
 * blocks }`, `faces` the record's asset ids by face index and `blocks` every
 * top-level paragraph or heading with a run on pages `from` to
 * `from + count - 1`, each sent whole with its digest and layout `ordinal`.
 *
 * Runs come only from the document's current live layout, with the file
 * unchanged since its merge: a key that is not that layout answers 409, as
 * `/api/pmd/page` does for a key no longer held. `blocks` is empty when runs
 * could not be given for that layout (hits off, a reshaped merge, a conflict
 * now, a record the reader refuses, or past the word cap). Never the disk
 * layout, whose text is not the editor's (rule 1).
 *
 * Dark behind `PMD_EDIT_ON_PAGES` (rule 7): 404 until an engine is on. GET
 * only, Tandem's own window only (`front`), loopback-only, `no-store`, JSON,
 * and not an AI surface: no MCP tool or channel route reads it (rule 10).
 */

const KEY = /^[0-9a-f]{64}:[0-9a-f]{16}$/;
/** Most pages one request may cover. */
export const MAX_RUN_PAGES = 16;

function pageNumber(v: unknown, least: number, most: number): number | null {
  if (typeof v !== "string" || !/^\d{1,6}$/.test(v)) return null;
  const n = Number(v);
  return n >= least && n <= most ? n : null;
}

export function makePmdRunsHandler(
  policy: OwnWindowPolicy | undefined,
  offered: () => boolean = () => runsOffered(),
) {
  return async (req: Request, res: Response): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    if (!offered()) {
      res.status(404).json({ error: "NOT_FOUND", message: "Not offered." });
      return;
    }
    const entry = front(req, res, policy);
    if (!entry) return;
    const key = typeof req.query.key === "string" ? req.query.key : "";
    const from = pageNumber(req.query.from, 0, 999_999);
    const count = pageNumber(req.query.count, 1, MAX_RUN_PAGES);
    if (!KEY.test(key) || from === null || count === null) {
      res.status(400).json({
        error: "BAD_REQUEST",
        message: `key, from and count (1 to ${MAX_RUN_PAGES}) are required.`,
      });
      return;
    }
    try {
      const l = await liveLayout(entry, key);
      if (!l) return stale(res);
      if (!l.runs || !l.laidOut.hits || underConflict(entry.id)) {
        res.json({ key, faces: [], blocks: [] });
        return;
      }
      const { token } = l.runs;
      const runs = await layoutRuns(token, key, from, count).catch(async (err) => {
        // Pushed out of the worker by another file's layout, or the worker restarted.
        if (!(err instanceof PmdPagesError) || !["gone", "crashed", "time"].includes(err.failure))
          throw err;
        if ((await layOutOnce(key, () => layOutLiveAgain(l))) !== key)
          throw new PmdPagesError("gone");
        return layoutRuns(token, key, from, count);
      });
      res.json({ key, ...runs });
    } catch (err) {
      if (err instanceof PmdPagesError && err.failure === "gone") return stale(res);
      failed(res, err);
    }
  };
}
