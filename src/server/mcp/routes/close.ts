import type { Request, Response } from "express";
import path from "path";
import { closeDocumentById } from "../document-service.js";
import { scrubPathForCaller, sendApiError } from "./_shared.js";

export async function handleClose(req: Request, res: Response): Promise<void> {
  const { documentId, discardUnsavedEdits } = (req.body ?? {}) as Record<string, unknown>;
  if (!documentId || typeof documentId !== "string") {
    res.status(400).json({ error: "BAD_REQUEST", message: "documentId is required" });
    return;
  }
  try {
    // `discardUnsavedEdits`: the editor's "close anyway" after a BACKUP_FAILED
    // refusal; it only returns a dirty `.pmd` close to what every other close is.
    const result = await closeDocumentById(documentId, {
      discardUnsavedEdits: discardUnsavedEdits === true,
    });
    if (!result.success && result.code === "BACKUP_FAILED") {
      // The close had unsaved edits to keep, and could not: the document is still open, and the editor keeps its tab.
      res.status(409).json({ error: "BACKUP_FAILED", message: result.error });
      return;
    }
    if (!result.success) {
      // path.basename: documentId is unsanitized request-body input; don't let
      // it flow raw into a log sink (CodeQL js/log-injection).
      console.warn(
        `[Tandem] API error (404): close failed for documentId=${path.basename(documentId)}: ${result.error}`,
      );
      res.status(404).json({ error: "NOT_FOUND", message: result.error });
      return;
    }
    // #1294: `closedPath` comes from the server's own docState, not from
    // anything the caller supplied — they send only a documentId — so returning
    // it whole hands a LAN caller the username and directory layout of a file
    // whose location they may never have known. No client code reads it.
    res.json({
      data: {
        closedPath: scrubPathForCaller(req, result.closedPath),
        activeDocumentId: result.activeDocumentId,
        // Whether the unsaved edits went to the Version history (a dirty
        // `.pmd`); the editor words its notice on it. A name only, no path.
        ...(result.unsavedEditsKept ? { unsavedEditsKept: true } : {}),
        // Or stayed only in the saved session, which reopens with the file.
        ...(result.sessionKept ? { sessionKept: true } : {}),
      },
    });
  } catch (err: unknown) {
    sendApiError(res, err);
  }
}
