import type { Request, Response } from "express";
import type { CopyRefusal, PageSize } from "../../../shared/pmd/copy.js";
import { assertLoopbackForMutation } from "../../integrations/api-routes.js";
import { type OwnWindowPolicy, refuseNotOwnWindow } from "../../models/own-window.js";
import { applyUserOpenDefault } from "../../ownership/changes.js";
import { getDocument } from "../../yjs/provider.js";
import { copyableDoc, prepareCopy, saveCopy } from "../pmd-copy.js";
import { sendApiError } from "./_shared.js";
import { covers, MAX_SV_CHARS } from "./pmd-pages.js";

/**
 * "Save a copy as Portable Markdown" (`mcp/pmd-copy.ts`), for a `.md` file.
 *
 * POST /api/pmd/copy `{ documentId, sv, pageSize: "letter" | "a4", pictures }`:
 * make the copy and hold it. Answers `{ data: PreparedCopy }`: a token for it,
 * what it left out or changed, and whether it has pages. `sv` is the editor's
 * state vector, as in `GET /api/pmd/pdf`: until the server holds every change
 * it names, the answer is `{ behind: true }` and the window asks again. A
 * window that gives up on the request ends the work.
 *
 * POST /api/pmd/copy/save `{ token }`: write that copy beside its original,
 * under a name nobody has, and open it. No path is accepted (#1654).
 *
 * Tandem's own window only, by its exact origin, like `pmd-comments.ts`: the
 * second writes a file, and the first names the pictures in the document's
 * folder. No tool can do either.
 */
export const PMD_COPY_OWN_WINDOW_MESSAGE = "Only Tandem's own window can make this copy.";

/** The gates both handlers hold for themselves; true when it answered. */
function refused(req: Request, res: Response, policy: OwnWindowPolicy | undefined): boolean {
  res.setHeader("Cache-Control", "no-store");
  if (!policy || policy.classify(req) === null) {
    refuseNotOwnWindow(res, PMD_COPY_OWN_WINDOW_MESSAGE);
    return true;
  }
  return assertLoopbackForMutation(req, res);
}

const badRequest = (res: Response, message: string) =>
  void res.status(400).json({ error: "BAD_REQUEST", message });

const isPageSize = (v: unknown): v is PageSize => v === "letter" || v === "a4";

const REFUSAL_STATUS: Partial<Record<CopyRefusal, number>> = {
  superseded: 409,
  "too-large": 413,
  time: 503,
};

export function makePmdCopyHandler(policy: OwnWindowPolicy | undefined) {
  return async (req: Request, res: Response): Promise<void> => {
    if (refused(req, res, policy)) return;
    const { documentId, sv, pageSize, pictures } = (req.body ?? {}) as Record<string, unknown>;
    const open = copyableDoc(documentId);
    if (!open) return badRequest(res, "documentId must name an open Markdown file.");
    if (!isPageSize(pageSize)) return badRequest(res, 'pageSize must be "letter" or "a4".');
    if (typeof sv !== "string" || typeof pictures !== "boolean") {
      return badRequest(res, "sv must be a string and pictures true or false.");
    }
    const doc = getDocument(open.id);
    if (!doc) {
      // The room is not loaded yet (just after a restart) or is being swapped.
      res.status(503).json({ error: "UNAVAILABLE", reason: "not-loaded" });
      return;
    }
    const covered = sv.length > MAX_SV_CHARS ? true : covers(doc, sv);
    if (covered === null) return badRequest(res, "A state vector is required.");
    if (!covered) {
      res.json({ behind: true });
      return;
    }
    // "close" also follows a finished answer, which leaves the copy held.
    const unwanted = new AbortController();
    res.once("close", () => {
      if (!res.writableFinished) unwanted.abort();
    });
    try {
      const made = await prepareCopy(open, doc, { pageSize, pictures }, unwanted.signal);
      if (typeof made === "string") {
        res.status(REFUSAL_STATUS[made] ?? 422).json({ error: "CANNOT_COPY", reason: made });
      } else {
        res.json({ data: made });
      }
    } catch (err: unknown) {
      sendApiError(res, err);
    }
  };
}

export function makePmdCopySaveHandler(policy: OwnWindowPolicy | undefined) {
  return async (req: Request, res: Response): Promise<void> => {
    if (refused(req, res, policy)) return;
    const { token } = (req.body ?? {}) as Record<string, unknown>;
    if (typeof token !== "string") return badRequest(res, "token must be a string.");
    try {
      const saved = await saveCopy(token);
      if (typeof saved === "string") {
        res.status(409).json({ error: "CANNOT_COPY", reason: saved });
        return;
      }
      // The user's own new file: ownership's default rule, as for a convert (#2358).
      applyUserOpenDefault(saved.documentId);
      res.json({ data: saved });
    } catch (err: unknown) {
      sendApiError(res, err);
    }
  };
}
