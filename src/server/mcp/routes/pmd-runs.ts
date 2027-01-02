import type { Request, Response } from "express";
import { runsOffered } from "../../file-io/pmd-fonts-offered.js";
import { layoutRuns, PmdPagesError } from "../../file-io/pmd-pages.js";
import type { OwnWindowPolicy } from "../../models/own-window.js";
import {
  failed,
  front,
  isLive,
  type Live,
  layOutLiveAgain,
  layOutOnce,
  liveJob,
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
 * `from + count - 1`, each sent whole with its digest, layout `ordinal` and
 * `copy` of `copies` (which of the editor's blocks with that digest it is),
 * and `drawn`: every laid-out block's drawn box on those pages, by path key,
 * with its ground (`drawn-extents.ts`), from which the window papers over a
 * block it shows only as a picture when moved text reaches it.
 *
 * Runs come only from the document's current live layout, with the file
 * unchanged since its merge: a key that is not that layout answers 409, as
 * `/api/pmd/page` does for a key no longer held. `blocks` is empty when runs
 * could not be given for that layout, and `cause` then says why: `hits`
 * (hits off or a reshaped merge), `conflict` (a conflict now), `words` (past
 * the word cap, MAX_RUN_WORDS) or `refused` (a record the reader or the
 * matcher refuses). Never the disk
 * layout, whose text is not the editor's (rule 1).
 *
 * Dark behind `PMD_EDIT_ON_PAGES` (rule 7): 404 until an engine is on. GET
 * only, Tandem's own window only (`front`), loopback-only, `no-store`, JSON,
 * and not an AI surface: no MCP tool or channel route reads it (rule 10).
 */

export const KEY = /^[0-9a-f]{64}:[0-9a-f]{16}$/;
/** Most pages one request may cover. */
export const MAX_RUN_PAGES = 16;

function pageNumber(v: unknown, least: number, most: number): number | null {
  if (typeof v !== "string" || !/^\d{1,6}$/.test(v)) return null;
  const n = Number(v);
  return n >= least && n <= most ? n : null;
}

function runsQuery(req: Request): { key: string; from: number; count: number } | null {
  const key = typeof req.query.key === "string" ? req.query.key : "";
  const from = pageNumber(req.query.from, 0, 999_999);
  const count = pageNumber(req.query.count, 1, MAX_RUN_PAGES);
  return KEY.test(key) && from !== null && count !== null ? { key, from, count } : null;
}

/**
 * `ask` for a live layout, laying it out again once, under its own token, if
 * the worker lost it. Not when `l` is no longer the document's live layout: an
 * old request must not re-lay out under an old token. The shared re-layout is
 * `liveJob(l)`, the one the page and fonts routes use for it.
 */
export function withLiveLayout<T>(id: string, l: Live, ask: () => Promise<T>): Promise<T> {
  return ask().catch(async (err) => {
    // Pushed out of the worker by another file's layout, or the worker restarted.
    if (!(err instanceof PmdPagesError) || !["gone", "crashed", "time"].includes(err.failure))
      throw err;
    if (!isLive(id, l)) throw new PmdPagesError("gone");
    if ((await layOutOnce(liveJob(l), () => layOutLiveAgain(l))) !== l.key)
      throw new PmdPagesError("gone");
    return ask();
  });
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
    const q = runsQuery(req);
    if (!q) {
      res.status(400).json({
        error: "BAD_REQUEST",
        message: `key, from and count (1 to ${MAX_RUN_PAGES}) are required.`,
      });
      return;
    }
    const { key, from, count } = q;
    try {
      const l = await liveLayout(entry, key);
      if (!l) return stale(res);
      if (!l.runs || !l.laidOut.hits) {
        res.json({ key, faces: [], blocks: [], cause: "hits" });
        return;
      }
      if (underConflict(entry.id)) {
        res.json({ key, faces: [], blocks: [], cause: "conflict" });
        return;
      }
      const { token } = l.runs;
      const runs = await withLiveLayout(entry.id, l, () => layoutRuns(token, key, from, count));
      // The wait (a re-layout can take seconds) may have outlived the layout:
      // answer only if it is still the document's live one, unchanged on disk.
      if ((await liveLayout(entry, key)) !== l) return stale(res);
      if (underConflict(entry.id)) {
        res.json({ key, faces: [], blocks: [], cause: "conflict" });
        return;
      }
      res.json({ key, ...runs });
    } catch (err) {
      if (err instanceof PmdPagesError && err.failure === "gone") return stale(res);
      failed(res, err);
    }
  };
}
