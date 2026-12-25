import type { Request, Response } from "express";
import { MAX_COMMENT_NAME } from "../../../shared/pmd/comments-state.js";
import { commentChoice, setCommentChoice } from "../../annotations/pmd-comment-store.js";
import { mirrorCommentChoice } from "../../documents/pmd-comment-choice.js";
import { getOpenDocs } from "../../documents/registry.js";
import { assertLoopbackForMutation } from "../../integrations/api-routes.js";
import { type OwnWindowPolicy, refuseNotOwnWindow } from "../../models/own-window.js";
import { getDocument } from "../../yjs/provider.js";
import {
  persistSkippedSaveSession,
  type SaveResult,
  saveDocumentToDiskRetryingLock,
} from "../document-service.js";
import { sendApiError } from "./_shared.js";

/** The file and answer a body names, or what is wrong with it. */
function readBody(body: unknown) {
  const { documentId, answer, name } = (body ?? {}) as Record<string, unknown>;
  if (answer !== "in" && answer !== "out") return 'answer must be "in" or "out".';
  if (typeof name !== "string" || name.length > MAX_COMMENT_NAME) {
    return `name must be a string of at most ${MAX_COMMENT_NAME} characters.`;
  }
  const open = typeof documentId === "string" ? getOpenDocs().get(documentId) : undefined;
  if (open?.format !== "pmd" || open.source !== "file") {
    return "documentId must name an open Portable Markdown file.";
  }
  return { id: open.id, filePath: open.filePath, answer, name: name.trim() || "Reviewer" } as const;
}

export const PMD_COMMENTS_OWN_WINDOW_MESSAGE = "This can only be changed from Tandem's own window.";

/**
 * POST /api/pmd/comments `{ documentId, answer: "in" | "out", name }`: do the
 * comments made in Tandem go into this `.pmd`? The answer is stored for the
 * file, and the file is saved when that changes what it should hold. The
 * reply carries the `SaveResult`, so the editor can say one didn't land.
 *
 * Tandem's own window only, by its exact origin: a yes puts text of the user's
 * where others can read it, and the shared allowlist would let a page on
 * another local port say it for them. No tool can say it either.
 */
export function makePmdCommentsHandler(ownWindow?: OwnWindowPolicy) {
  return async (req: Request, res: Response): Promise<void> => {
    if (!ownWindow || ownWindow.classify(req) === null) {
      refuseNotOwnWindow(res, PMD_COMMENTS_OWN_WINDOW_MESSAGE);
      return;
    }
    if (assertLoopbackForMutation(req, res)) return;
    const asked = readBody(req.body);
    if (typeof asked === "string") {
      res.status(400).json({ error: "BAD_REQUEST", message: asked });
      return;
    }
    const { id, filePath, answer, name } = asked;
    try {
      const had = commentChoice(filePath)?.answer;
      await setCommentChoice(filePath, { answer, name });
      // Not `getOrCreate`: the tab may have closed meanwhile.
      const doc = getDocument(id);
      if (doc) mirrorCommentChoice(doc, filePath);
      let save: SaveResult | undefined;
      if (answer === "in" || had === "in") {
        save = await saveDocumentToDiskRetryingLock(id, "manual");
        // As `POST /api/save` does: a save that didn't land leaves no clean-looking session.
        if (save.status === "skipped") await persistSkippedSaveSession(id);
      }
      res.json({ data: { answer, ...(save ? { save } : {}) } });
    } catch (err: unknown) {
      sendApiError(res, err);
    }
  };
}
