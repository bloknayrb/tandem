import type { Request, Response } from "express";
import type { FontSource } from "../../file-io/pmd/font-assets.js";
import { rebuiltFonts } from "../../file-io/pmd-fonts.js";
import { fontsOffered } from "../../file-io/pmd-fonts-offered.js";
import { fontsSource, PmdPagesError } from "../../file-io/pmd-pages.js";
import type { OwnWindowPolicy } from "../../models/own-window.js";
import { failed, front, heldLayout, layOutOnce, stale } from "./pmd-pages.js";

/**
 * GET /api/pmd/fonts?documentId=&key=[&have=] — the faces of a layout the
 * document holds (`key`, from `/api/pmd/pages`), rebuilt by Tandem (ADR-063
 * rule 5), for the window to load with `FontFace`. Answers `faceSet`, the hash
 * of the file's font assets; with `have` equal to it, only `{ faceSet, same }`.
 * Otherwise `families` (asset id → family) and each distinct face once as
 * base64, or `refused` with the reason the file's faces cannot be shown (its
 * pages then stay a picture).
 *
 * Dark behind `PMD_EDIT_ON_PAGES` (rule 7): 404 until an engine is on, and on
 * the desktop app until the app's own engine is. Otherwise as `/api/pmd/page`:
 * Tandem's own window only (`front`), loopback-only, a held key or 409, and
 * never an AI surface (rule 10: no MCP tool or channel route reads it). JSON,
 * never a `font/*` response, so no page can load the route as a font.
 */

const KEY = /^[0-9a-f]{64}:[0-9a-f]{16}$/;
const FACE_SET = /^[0-9a-f]{64}$/;

/** 503, always with `Retry-After`, naming why (busy, or a failure that may pass): the window asks again. */
function unavailable(res: Response, reason: string): void {
  res.setHeader("Retry-After", "2");
  res.status(503).json({ error: "UNAVAILABLE", reason });
}

/** The file's font assets for a held layout, laying it out again once if the worker lost it. */
async function sourceOf(
  key: string,
  have: string,
  held: { job: string; again: () => Promise<string> },
) {
  return fontsSource(key, have).catch(async (err) => {
    // Pushed out of the worker by another file's layout, or the worker restarted.
    if (!(err instanceof PmdPagesError) || !["gone", "crashed"].includes(err.failure)) throw err;
    if ((await layOutOnce(held.job, held.again)) !== key) throw new PmdPagesError("gone");
    return fontsSource(key, have).catch((late) => {
      throw late instanceof PmdPagesError && late.failure === "gone"
        ? new PmdPagesError("unavailable")
        : late;
    });
  });
}

/** Answer the file's faces from its font assets. */
async function answerFaces(res: Response, source: FontSource): Promise<void> {
  if (!source.ok) {
    res.json({ refused: { reason: source.reason } });
    return;
  }
  if (source.same) {
    res.json({ faceSet: source.faceSet, same: true });
    return;
  }
  // No font assets: nothing to rebuild, so no worker and no rebuild slot.
  const fonts =
    source.assets.length === 0
      ? { ok: true as const, families: {}, faces: [] }
      : await rebuiltFonts(source.faceSet, source.assets);
  // Busy, or a failure that may have been the machine's: the window asks again.
  if (!fonts.ok && (fonts.reason === "busy" || "retry" in fonts))
    return unavailable(res, fonts.reason);
  if (!fonts.ok) {
    res.json({ faceSet: source.faceSet, refused: { reason: fonts.reason } });
    return;
  }
  res.json({
    faceSet: source.faceSet,
    families: fonts.families,
    faces: fonts.faces.map((f) => ({
      family: f.family,
      data: Buffer.from(f.bytes).toString("base64"),
    })),
  });
}

export function makePmdFontsHandler(
  policy: OwnWindowPolicy | undefined,
  offered: () => boolean = () => fontsOffered(),
) {
  return async (req: Request, res: Response): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    if (!offered()) {
      res.status(404).json({ error: "NOT_FOUND", message: "Not offered." });
      return;
    }
    const entry = front(req, res, policy);
    if (!entry) return;
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    const key = typeof req.query.key === "string" ? req.query.key : "";
    const have = typeof req.query.have === "string" ? req.query.have : "";
    if (!KEY.test(key) || (have !== "" && !FACE_SET.test(have))) {
      res.status(400).json({
        error: "BAD_REQUEST",
        message: "key is required, and have, if given, must be a face set hash.",
      });
      return;
    }
    try {
      const held = await heldLayout(entry, key);
      if (!held) return stale(res);
      await answerFaces(res, await sourceOf(key, have, held));
    } catch (err) {
      if (err instanceof PmdPagesError && err.failure === "gone") return stale(res);
      if (err instanceof PmdPagesError && err.failure === "unavailable")
        return unavailable(res, "unavailable");
      failed(res, err);
    }
  };
}
