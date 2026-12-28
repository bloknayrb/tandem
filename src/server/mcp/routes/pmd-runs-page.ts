import type { Request, Response } from "express";
import { runsOffered } from "../../file-io/pmd-fonts-offered.js";
import { drawPage, drawPageWithout, PmdPagesError } from "../../file-io/pmd-pages.js";
import type { OwnWindowPolicy } from "../../models/own-window.js";
import { failed, front, type Live, liveLayout, stale, underConflict } from "./pmd-pages.js";
import { KEY, withLiveLayout } from "./pmd-runs.js";
import type { OpenPmd } from "./pmd-view.js";

type Query = { key: string; n: number; without: number[] };

/**
 * GET /api/pmd/runs/page?documentId=&key=&n=&without=3,7,12 — page `n` of the
 * document's live layout `key`, drawn without the words of the top-level
 * blocks `without` names by their runs' `ordinal`, which the window draws
 * itself (page-editing plan step 2; ADR-063 rules 1, 3 and 8): the page
 * route's `{ svg, hits? }` plus `without`, echoed as sent, and `removed`, the
 * ordinals removed from this page (null: drawn whole; `[]`: nothing of
 * theirs was on it, which is not a stripped page).
 *
 * Only from the live layout and its own runs token, as `/api/pmd/runs` (a key
 * that is not that layout answers 409, checked again after the worker), never
 * a disk layout (rule 1). With no runs, or under a conflict, the page is drawn
 * whole. Whenever the layout's runs were read, the ordinals are checked: one
 * the runs do not hold answers 400, even for a page then drawn whole; one with
 * no run on page `n` is ignored, so the window can send one list for every
 * page (`removed: []` when none was on it). Under a conflict, or with no runs,
 * every list answers the whole page (`removed: null`), and under a conflict
 * the answer says `conflict: true`, so the window can tell it from a page
 * that cannot be stripped safely, which is drawn whole too
 * (`pmd/page-strip.ts`).
 *
 * The window's side (step 4, and the lazy drawings of PR 4.4): it shows such
 * a page only while every block it named is drawn by the editor (paired, or
 * flowing since an edit) or deleted, so nothing is drawn twice; a whole page
 * answered to a list, or a 400, ends editing on the page.
 *
 * Dark behind `PMD_EDIT_ON_PAGES` (rule 7): 404 `NOT_FOUND`, as `/api/pmd/runs`, until an engine
 * is on, before anything is read. GET only, Tandem's own window only, loopback-
 * only, `no-store`, and not an AI surface (rule 10).
 */

/** The longest `without` accepted, in characters. */
export const MAX_WITHOUT_CHARS = 8_192;
const WITHOUT = /^\d{1,6}(?:,\d{1,6})*$/;

function withoutOf(v: unknown): number[] | null {
  if (typeof v !== "string" || v.length > MAX_WITHOUT_CHARS || !WITHOUT.test(v)) return null;
  const out = v.split(",").map(Number);
  return out.every((o, i) => i === 0 || o > out[i - 1]) ? out : null;
}

function pageQuery(req: Request): Query | null {
  const key = typeof req.query.key === "string" ? req.query.key : "";
  const n =
    typeof req.query.n === "string" && /^\d{1,6}$/.test(req.query.n) ? Number(req.query.n) : -1;
  const without = withoutOf(req.query.without);
  return KEY.test(key) && n >= 0 && without ? { key, n, without } : null;
}

export function makePmdRunsPageHandler(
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
    const q = pageQuery(req);
    if (!q) {
      res.status(400).json({
        error: "BAD_REQUEST",
        message: "key, n and without (ascending block ordinals) are required.",
      });
      return;
    }
    try {
      await answer(res, entry, await liveLayout(entry, q.key), q);
    } catch (err) {
      refused(res, err);
    }
  };
}

async function answer(res: Response, entry: OpenPmd, l: Live | null, q: Query): Promise<void> {
  const { key, n, without } = q;
  const { id } = entry;
  if (!l) return stale(res);
  if (n >= l.laidOut.info.pages) {
    res.status(404).json({ error: "NO_SUCH_PAGE", message: "No such page." });
    return;
  }
  const conflictAtAsk = underConflict(id);
  const runs = l.runs && l.laidOut.hits && !conflictAtAsk ? l.runs : null;
  const whole = async () => ({ ...(await drawPage(key, n)), removed: null });
  const page = await withLiveLayout(id, l, () =>
    runs ? drawPageWithout(key, runs.token, n, without) : whole(),
  );
  // The wait may have outlived the layout, or a conflict may have come.
  if ((await liveLayout(entry, key)) !== l) return stale(res);
  if (page.removed !== null && underConflict(id)) {
    const drawn = await withLiveLayout(id, l, whole);
    if ((await liveLayout(entry, key)) !== l) return stale(res);
    res.json({ ...drawn, without, conflict: true });
    return;
  }
  // Drawn whole under a conflict (at the ask, or one that began while it was
  // drawn), not because the page could not be stripped safely: the window
  // ends editing with the not-live note for it.
  const conflicted = page.removed === null && (conflictAtAsk || underConflict(id));
  res.json({ ...page, without, ...(conflicted ? { conflict: true } : {}) });
}

function refused(res: Response, err: unknown): void {
  if (err instanceof PmdPagesError && err.failure === "gone") return stale(res);
  if (err instanceof PmdPagesError && err.failure === "unknown-block") {
    res.status(400).json({ error: "UNKNOWN_BLOCK", message: "A block in without has no runs." });
    return;
  }
  failed(res, err);
}
