import type { Request, Response } from "express";
import { type FindNoteRefusal, MAX_LINK_TARGET } from "../../../shared/wikilink.js";
import { isInTandemFolder } from "../../documents/editable-tier.js";
import { getOpenDocs } from "../../documents/registry.js";
import { findByName } from "../../file-io/find-by-name.js";
import { assertLoopbackForMutation } from "../../integrations/api-routes.js";
import { type OwnWindowPolicy, refuseNotOwnWindow } from "../../models/own-window.js";

/**
 * POST /api/document/find-note `{ documentId, target }`: the notes a `[[link]]`
 * in an open Markdown document could mean (`file-io/find-by-name.ts`). Answers
 * `{ data: FoundNotes }`, or 409 with why nothing was looked up.
 *
 * It opens nothing: the window then asks `/api/open`, which checks the path for
 * itself. A POST though it changes nothing, so the name is in no address.
 *
 * Tandem's own window only, by its exact origin, and no tool can ask: the
 * answer names files the user has not opened. No path is accepted. Nothing here
 * is logged.
 */
export const FIND_NOTE_OWN_WINDOW_MESSAGE = "Only Tandem's own window can look up a note.";

const refuse = (res: Response, reason: FindNoteRefusal) =>
  void res.status(409).json({ error: "CANNOT_FIND", reason, message: "Nothing was looked up." });

export function makeFindNoteHandler(policy: OwnWindowPolicy | undefined) {
  return async (req: Request, res: Response): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    if (!policy || policy.classify(req) === null) {
      refuseNotOwnWindow(res, FIND_NOTE_OWN_WINDOW_MESSAGE);
      return;
    }
    if (assertLoopbackForMutation(req, res)) return;
    const { documentId, target } = (req.body ?? {}) as Record<string, unknown>;
    const open = typeof documentId === "string" ? getOpenDocs().get(documentId) : undefined;
    if (open?.format !== "md" || typeof target !== "string" || target.length > MAX_LINK_TARGET) {
      res.status(400).json({
        error: "BAD_REQUEST",
        message: "documentId must name an open Markdown document, and target be a string.",
      });
      return;
    }
    if (open.source !== "file" || isInTandemFolder(open.filePath)) return refuse(res, "no-folder");
    const gone = new AbortController();
    res.on("close", () => gone.abort());
    const found = await findByName({ filePath: open.filePath, target, signal: gone.signal });
    if (gone.signal.aborted) return;
    if (typeof found === "string") refuse(res, found);
    else res.json({ data: found });
  };
}
