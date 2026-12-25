import type { Request, Response } from "express";
import { makeEditable } from "../../documents/make-editable.js";
import { assertLoopbackForMutation } from "../../integrations/api-routes.js";
import { type OwnWindowPolicy, refuseNotOwnWindow } from "../../models/own-window.js";
import { applyUserOpenDefault } from "../../sessions/ownership.js";
import { isValidDocumentId, sendApiError } from "./_shared.js";

export const MAKE_EDITABLE_OWN_WINDOW_MESSAGE =
  "A document can only be made editable from Tandem's own window.";

/**
 * POST /api/document/make-editable (#1590). Body: `{ documentId }`, required:
 * the server's active document is not the client's focused tab.
 *
 * Only Tandem's own window may call it (`models/own-window.ts`), not merely an
 * allowlisted origin: read-only is the user's protection against writes, so a
 * page on another local port must not be able to lift it. With no policy (a
 * server built without one) every request is refused.
 */
export function makeMakeEditableHandler(ownWindow: OwnWindowPolicy | undefined) {
  return async (req: Request, res: Response): Promise<void> => {
    if (!ownWindow || ownWindow.classify(req) === null) {
      refuseNotOwnWindow(res, MAKE_EDITABLE_OWN_WINDOW_MESSAGE);
      return;
    }
    if (assertLoopbackForMutation(req, res)) return;
    const { documentId } = (req.body ?? {}) as Record<string, unknown>;
    if (!isValidDocumentId(documentId)) {
      res.status(400).json({ error: "BAD_REQUEST", message: "documentId is required." });
      return;
    }
    try {
      const made = await makeEditable(documentId);
      if (made.how === "copy") applyUserOpenDefault(made.documentId);
      res.json({ data: made });
    } catch (err: unknown) {
      sendApiError(res, err);
    }
  };
}
