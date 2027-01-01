import type { Request, Response } from "express";
import type { MarkdownSource } from "../../../shared/markdown-source.js";
import {
  DocumentChangedError,
  MAX_SOURCE_BYTES,
  REVISION,
} from "../../documents/markdown-source.js";
import {
  applyPmdSource,
  checkPmdSource,
  PmdSourceRefusal,
  readPmdSource,
} from "../../documents/pmd-source.js";
import { getOpenDocs, type OpenDoc } from "../../documents/registry.js";
import { toLf } from "../../file-io/line-endings.js";
import type { OwnWindowPolicy } from "../../models/own-window.js";
import { sendApiError, sendDocumentChanged } from "./_shared.js";
import { front } from "./pmd-pages.js";
import { refusedToOthers } from "./refused-to-others.js";

/**
 * The source view of an open `.pmd` (`documents/pmd-source.ts`). The answers
 * are those of the Markdown one (`GET /api/document/raw`, `POST
 * /api/document/reload`), so the window handles both the same way.
 *
 * GET /api/pmd/source?documentId=: the file's text as a save would write it
 * now, `{ markdown, revision }`. Its body section only.
 *
 * POST /api/pmd/source `{ documentId, markdown, revision }`: put an edited one
 * in the document. Nothing is written to the file. `409 DOCUMENT_CHANGED`, with
 * the source as it is now, when the document no longer reads as `revision`.
 *
 * POST /api/pmd/source/check `{ documentId, markdown }`: what stops the
 * document from having pages with that text, a `SourceCheck`. Changes nothing.
 *
 * Tandem's own window only, like the pages routes and the compare view of a
 * `.pmd`. No tool reaches them.
 */
export const PMD_SOURCE_OWN_WINDOW_MESSAGE = "Only Tandem's own window can edit a file's source.";

function refuse(res: Response, err: unknown): void {
  if (err instanceof PmdSourceRefusal) {
    res.status(err.status).json({ error: err.label, message: err.message });
  } else {
    sendApiError(res, err);
  }
}

export function makePmdSourceHandler(policy: OwnWindowPolicy | undefined) {
  return async (req: Request, res: Response): Promise<void> => {
    const entry = front(req, res, policy, PMD_SOURCE_OWN_WINDOW_MESSAGE);
    if (!entry) return;
    try {
      res.json(await readPmdSource(entry));
    } catch (err: unknown) {
      refuse(res, err);
    }
  };
}

/** The document and text a POST names, or null when it answered. */
function asked(
  req: Request,
  res: Response,
  policy: OwnWindowPolicy | undefined,
): { entry: OpenDoc; markdown: string } | null {
  if (refusedToOthers(req, res, policy, PMD_SOURCE_OWN_WINDOW_MESSAGE)) return null;
  const { documentId, markdown } = (req.body ?? {}) as Record<string, unknown>;
  const entry = typeof documentId === "string" ? getOpenDocs().get(documentId) : undefined;
  if (entry?.format !== "pmd" || entry.source !== "file") {
    res.status(404).json({
      error: "NOT_FOUND",
      message: "documentId must name an open Portable Markdown file.",
    });
    return null;
  }
  if (typeof markdown !== "string") {
    res.status(400).json({ error: "BAD_REQUEST", message: "markdown (string) is required." });
    return null;
  }
  if (Buffer.byteLength(markdown) > MAX_SOURCE_BYTES) {
    res
      .status(413)
      .json({ error: "PAYLOAD_TOO_LARGE", message: "This text is over the source view's 1 MB." });
    return null;
  }
  return { entry, markdown: toLf(markdown).replace(/\r/g, "\n") };
}

/** The source after the apply, or null when the document no longer reads as `revision`. */
async function applyOrStale(
  entry: OpenDoc,
  markdown: string,
  revision: string,
): Promise<MarkdownSource | null> {
  try {
    return await applyPmdSource(entry, markdown, revision);
  } catch (err: unknown) {
    if (err instanceof DocumentChangedError) return null;
    throw err;
  }
}

export function makePmdSourceApplyHandler(policy: OwnWindowPolicy | undefined) {
  return async (req: Request, res: Response): Promise<void> => {
    const ask = asked(req, res, policy);
    if (!ask) return;
    const { revision } = req.body as Record<string, unknown>;
    if (typeof revision !== "string" || !REVISION.test(revision)) {
      res.status(400).json({ error: "BAD_REQUEST", message: "revision is required." });
      return;
    }
    try {
      const source = await applyOrStale(ask.entry, ask.markdown, revision);
      if (source) res.json({ success: true, ...source });
      // A new reading refuses a file that changed on disk itself.
      else sendDocumentChanged(res, await readPmdSource(ask.entry));
    } catch (err: unknown) {
      refuse(res, err);
    }
  };
}

export function makePmdSourceCheckHandler(policy: OwnWindowPolicy | undefined) {
  return async (req: Request, res: Response): Promise<void> => {
    const ask = asked(req, res, policy);
    if (!ask) return;
    try {
      res.json(await checkPmdSource(ask.entry, ask.markdown, () => req.socket.destroyed === true));
    } catch (err: unknown) {
      refuse(res, err);
    }
  };
}
