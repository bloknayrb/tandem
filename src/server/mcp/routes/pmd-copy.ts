import type { Request, Response } from "express";
import type { CopyRefusal, PageSize, SavedCopy, SaveRefusal } from "../../../shared/pmd/copy.js";
import { isPmdPath } from "../../../shared/pmd/path.js";
import { assertLoopbackForMutation } from "../../integrations/api-routes.js";
import { type OwnWindowPolicy, refuseNotOwnWindow } from "../../models/own-window.js";
import { applyUserOpenDefault } from "../../ownership/changes.js";
import { copyableDoc, copyText, openSavedCopy, prepareCopy, saveCopy } from "../pmd-copy.js";
import { sendApiError } from "./_shared.js";
import { caughtUpDoc } from "./pmd-pages.js";

/**
 * "Save a copy as Portable Markdown" (`mcp/pmd-copy.ts`), for a Markdown document.
 *
 * POST /api/pmd/copy `{ documentId, sv, pageSize: "letter" | "a4", pictures }`:
 * make the copy and hold it. Answers `{ data: PreparedCopy }`: a token for it,
 * what it left out or changed, and whether it has pages. `sv` is the editor's
 * state vector, as in `GET /api/pmd/pdf`: until the server holds every change
 * it names, the answer is `{ behind: true }` and the window asks again. A
 * window that gives up on the request ends the work.
 *
 * POST /api/pmd/copy/save `{ token }`: write that copy beside its original,
 * under a name nobody has, and open it. Answers `{ data: SavedCopy }`, or why
 * not (`SaveRefusal`). No path to write to is accepted (#1654).
 *
 * POST /api/pmd/copy/text `{ token }`: that copy itself, `{ data: { text } }`,
 * for a document with no folder to save in, or one that can't be written. The
 * user picks the place, in the desktop app's own save window or as a browser's
 * download.
 *
 * POST /api/pmd/copy/open `{ token, filePath }`: open the file saved there as a
 * new one, which `/api/open` can't be told: nothing Tandem holds of a deleted
 * file with that name takes its place. Only a file that is, byte for byte, the
 * text last handed out for `token`, and once. Answers `{ data: SavedCopy }`.
 *
 * Tandem's own window only, by its exact origin, like `pmd-comments.ts`: they
 * write a file, hand out its text, and name the pictures in the document's
 * folder. No tool can do any of it. Nothing here logs a path; opening the copy
 * can, when it fails, as for any file Tandem opens.
 */
export const PMD_COPY_OWN_WINDOW_MESSAGE = "Only Tandem's own window can make this copy.";

/** The gates every handler holds for itself; true when it answered. */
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

/** The body's token, or null when it answered. */
function tokenOf(req: Request, res: Response): string | null {
  const { token } = (req.body ?? {}) as Record<string, unknown>;
  if (typeof token === "string") return token;
  badRequest(res, "token must be a string.");
  return null;
}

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
    if (!open) return badRequest(res, "documentId must name an open Markdown document.");
    if (!isPageSize(pageSize)) return badRequest(res, 'pageSize must be "letter" or "a4".');
    if (typeof sv !== "string" || typeof pictures !== "boolean") {
      return badRequest(res, "sv must be a string and pictures true or false.");
    }
    const doc = caughtUpDoc(res, open.id, sv);
    if (!doc) return;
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
    const token = tokenOf(req, res);
    if (token === null) return;
    try {
      const saved = await saveCopy(token);
      if (typeof saved === "string") unsaved(res, saved);
      else sendSaved(res, saved);
    } catch (err: unknown) {
      sendApiError(res, err);
    }
  };
}

export function makePmdCopyTextHandler(policy: OwnWindowPolicy | undefined) {
  return (req: Request, res: Response): void => {
    if (refused(req, res, policy)) return;
    const token = tokenOf(req, res);
    if (token === null) return;
    const copy = copyText(token);
    if (typeof copy === "string") unsaved(res, copy);
    else res.json({ data: copy });
  };
}

export function makePmdCopyOpenHandler(policy: OwnWindowPolicy | undefined) {
  return async (req: Request, res: Response): Promise<void> => {
    if (refused(req, res, policy)) return;
    const token = tokenOf(req, res);
    if (token === null) return;
    const { filePath } = req.body as Record<string, unknown>;
    if (typeof filePath !== "string" || !isPmdPath(filePath)) {
      return badRequest(res, "filePath must name a .pmd file.");
    }
    const saved = await openSavedCopy(token, filePath);
    if (typeof saved === "string") unsaved(res, saved);
    else sendSaved(res, saved);
  };
}

const unsaved = (res: Response, reason: SaveRefusal) =>
  void res.status(409).json({ error: "CANNOT_COPY", reason });

function sendSaved(res: Response, saved: SavedCopy): void {
  // The user's own new file: ownership's default rule, as for a convert (#2358).
  if (saved.documentId !== null) applyUserOpenDefault(saved.documentId);
  res.json({ data: saved });
}
