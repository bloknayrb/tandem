import type { Request, Response } from "express";

import { API_DOCUMENT_RELOAD } from "../../../shared/api-paths.js";
import {
  DocumentChangedError,
  MAX_SOURCE_BYTES,
  REVISION,
  readMarkdownSource,
} from "../../documents/markdown-source.js";
import { hasDoc } from "../../documents/registry.js";
import { reloadDocumentFromMarkdown } from "../../documents/reload-family.js";
import {
  assertLoopbackForMutation,
  assertOriginAllowlisted,
} from "../../integrations/api-routes.js";
import { getDocument } from "../../yjs/provider.js";
import { isValidDocumentId, sendApiError, sendDocumentChanged } from "./_shared.js";

/**
 * POST /api/document/reload — replace a document's content from a user-supplied
 * markdown string (raw-markdown source view/edit, #1021).
 *
 * Gated on origin allowlist + loopback (#1121 F6): replacing document content
 * is destructive and must not be reachable by authenticated LAN peers.
 *
 * The client must send the source view's exact document ID. Active-document
 * state is process-global and can change in another window while a source
 * commit is in flight, so it is never used as a fallback here. The ID is
 * bounded, restricted to room-name characters, and re-resolved against the
 * live registry before the server-managed file path can be reached.
 *
 * `revision` names the text the edits started from. When the document reads
 * otherwise by the time the text would go in (Claude edited it, or another
 * window), nothing is changed and the answer is `409 DOCUMENT_CHANGED` with the
 * text it holds now, for the source view to merge. It is required: a commit
 * without one would replace those edits unseen.
 */
export async function handleReloadFromMarkdown(req: Request, res: Response): Promise<void> {
  if (assertOriginAllowlisted(req, res, API_DOCUMENT_RELOAD)) return;
  if (assertLoopbackForMutation(req, res)) return;
  const { documentId, markdown, revision } = (req.body ?? {}) as Record<string, unknown>;
  if (!isValidDocumentId(documentId)) {
    res.status(400).json({ error: "BAD_REQUEST", message: "documentId is invalid." });
    return;
  }
  if (typeof markdown !== "string") {
    res.status(400).json({ error: "BAD_REQUEST", message: "markdown (string) is required." });
    return;
  }
  if (typeof revision !== "string" || !REVISION.test(revision)) {
    res.status(400).json({
      error: "BAD_REQUEST",
      message:
        "This window is from an older version of Tandem. Copy your text, then reload the window.",
    });
    return;
  }
  if (Buffer.byteLength(markdown, "utf-8") > MAX_SOURCE_BYTES) {
    res
      .status(413)
      .json({ error: "PAYLOAD_TOO_LARGE", message: "Markdown exceeds the 1MB reload limit." });
    return;
  }
  if (!hasDoc(documentId)) {
    res.status(404).json({ error: "NOT_FOUND", message: "Document is not open." });
    return;
  }
  try {
    const source = await reloadDocumentFromMarkdown(documentId, markdown, revision);
    res.json({ success: true, ...source });
  } catch (err: unknown) {
    // Read here, not carried by the error: nothing from a thrown error goes out beside the text.
    const doc = err instanceof DocumentChangedError ? getDocument(documentId) : undefined;
    if (doc) {
      sendDocumentChanged(res, readMarkdownSource(doc));
      return;
    }
    sendApiError(res, err);
  }
}
