import type { Request, Response } from "express";
import { yDocToMdast } from "../../file-io/mdast-ydoc.js";
import { decodePmd } from "../../file-io/pmd-adapter.js";
import { exportPmdPdf } from "../../file-io/pmd-pdf.js";
import type { OwnWindowPolicy } from "../../models/own-window.js";
import { getDocument } from "../../yjs/provider.js";
import { covers, front, MAX_SV_CHARS } from "./pmd-pages.js";
import { readPmdBytes } from "./pmd-view.js";

/**
 * GET /api/pmd/pdf?documentId=&sv= — an open `.pmd` as a PDF: the text a save
 * would write now (the file merged with the editor's unsaved edits), laid out
 * and checked in a worker of its own (`file-io/pmd-pdf.ts`). The file's
 * comments are left out. `sv` is the editor's state vector; until the server
 * holds every change it names, the answer is `{ behind: true }` and the editor
 * asks again. A vector past `MAX_SV_CHARS` (a document reloaded many times) is
 * not compared: the PDF is then the server's text, which is what a save writes,
 * and can miss only an edit still on its way.
 *
 * For the editor alone, like the pages routes: loopback-only, answered only to
 * Tandem's own window, the file read from the path the registry holds. Not an
 * AI surface: no MCP tool or channel route reaches it. The PDF is sent as an
 * attachment with no file name (the editor names it) and is never cached.
 */
export function makePmdPdfHandler(policy: OwnWindowPolicy | undefined) {
  return async (req: Request, res: Response): Promise<void> => {
    const entry = front(req, res, policy);
    if (!entry) return;
    res.setHeader("Cache-Control", "no-store");
    const sv = typeof req.query.sv === "string" ? req.query.sv : "";
    const doc = getDocument(entry.id);
    if (!doc) {
      // The room is not loaded yet (just after a restart) or is being swapped.
      res.status(503).json({ error: "UNAVAILABLE", reason: "not-loaded" });
      return;
    }
    const covered = sv.length > MAX_SV_CHARS ? true : covers(doc, sv);
    if (covered === null) {
      res.status(400).json({ error: "BAD_REQUEST", message: "A state vector is required." });
      return;
    }
    if (!covered) {
      res.json({ behind: true });
      return;
    }
    let out: Awaited<ReturnType<typeof exportPmdPdf>>;
    try {
      const read = await readPmdBytes(entry.filePath);
      if (read === "too-large") {
        res.status(413).json({ error: "FILE_TOO_LARGE", message: "The file is too large." });
        return;
      }
      // The tree is read after the file, with no await between it and the export's start.
      const editedJson = JSON.stringify(yDocToMdast(doc));
      out = await exportPmdPdf(decodePmd(read.bytes), editedJson);
    } catch (err) {
      unreadable(res, err);
      return;
    }
    if (out.ok) {
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", "attachment");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.end(Buffer.from(out.pdf.buffer, out.pdf.byteOffset, out.pdf.byteLength));
      return;
    }
    refuse(res, out);
  };
}

const GONE = new Set(["ENOENT", "ENOTDIR", "EISDIR", "ELOOP", "ENAMETOOLONG", "ENOTREG"]);

/** The file gone (404) or unreadable just now, such as locked by another program (503). */
function unreadable(res: Response, err: unknown): void {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (code && GONE.has(code))
    res.status(404).json({ error: "FILE_GONE", message: "The file is not where it was opened." });
  else res.status(503).json({ error: "UNAVAILABLE", reason: "unreadable" });
}

type Refusal = Extract<Awaited<ReturnType<typeof exportPmdPdf>>, { ok: false }>;

function refuse(res: Response, out: Refusal): void {
  const { reason } = out;
  if (reason === "busy") {
    res.status(429).json({ error: "BUSY", message: "Another PDF is being made." });
  } else if (reason === "links") {
    res.status(422).json({ error: "PDF_LINKS", reason, links: out.links ?? [] });
  } else if (reason === "too-large") {
    res.status(413).json({ error: "FILE_TOO_LARGE", message: "The PDF would be too large." });
  } else if (reason === "cannot-merge") {
    res.status(409).json({ error: "CANNOT_MERGE", reason });
  } else {
    // A time-out may be a loaded machine, so it is retryable, never "can't lay this out".
    const own = ["trap", "bad-output", "not-pmd", "refused"].includes(reason);
    res.status(own ? 422 : 503).json({ error: own ? "CANNOT_EXPORT" : "UNAVAILABLE", reason });
  }
}
