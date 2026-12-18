import fs from "node:fs/promises";
import type { Request, Response } from "express";
import { DEFAULT_BREAK_RULES, type PmdViewData } from "../../../shared/pmd/view-data.js";
import { isLoopback } from "../../auth/middleware.js";
import { getOpenDocs } from "../../documents/registry.js";
import { readPmdViewInWorker } from "../../file-io/md-parse.js";
import { decodePmd } from "../../file-io/pmd-adapter.js";

/**
 * GET /api/pmd/view?documentId= — what the editor draws from an open `.pmd`'s
 * non-body sections: the style's page breaks, the form's values and the
 * meta's `lang` (`src/shared/pmd/view-data.ts`).
 *
 * Those sections never enter the Y.Doc and Tandem never edits them (a save
 * merges only the body into the file on disk), so the file on disk is their
 * current state. They are read from the path the registry holds for the
 * document, never one the caller names, in the worker, and cached per
 * document until the file's size or mtime changes.
 *
 * This route is for the editor alone. It is not an AI surface: no MCP tool
 * or channel route reads it (`tests/server/pmd-view-route.test.ts`).
 *
 * Loopback-only, like `/api/document/raw`: form values are the user's text.
 */

interface Cached {
  path: string;
  mtimeMs: number;
  size: number;
  data: PmdViewData;
}

const cache = new Map<string, Cached>();
/** A handful of open `.pmd` tabs at most; the oldest entry goes first. */
const MAX_CACHED = 32;

const EMPTY: PmdViewData = { breaks: [...DEFAULT_BREAK_RULES], form: {} };

export function clearPmdViewCache(): void {
  cache.clear();
}

export async function handleGetPmdView(req: Request, res: Response): Promise<void> {
  res.setHeader("Cache-Control", "no-store");
  if (!isLoopback(req.socket.remoteAddress)) {
    res.status(403).json({ error: "FORBIDDEN", message: "Loopback only." });
    return;
  }
  const docId = typeof req.query.documentId === "string" ? req.query.documentId : null;
  if (!docId) {
    res.status(400).json({ error: "BAD_REQUEST", message: "documentId is required." });
    return;
  }
  const entry = getOpenDocs().get(docId);
  if (!entry) {
    res.status(404).json({ error: "NOT_FOUND", message: "Document is not open." });
    return;
  }
  if (entry.format !== "pmd") {
    res.status(400).json({ error: "BAD_REQUEST", message: "Not a Portable Markdown document." });
    return;
  }
  // An upload has no file to read its other sections from.
  if (entry.source !== "file") {
    res.json(EMPTY);
    return;
  }
  try {
    const stat = await fs.stat(entry.filePath);
    const hit = cache.get(docId);
    if (
      hit &&
      hit.path === entry.filePath &&
      hit.mtimeMs === stat.mtimeMs &&
      hit.size === stat.size
    ) {
      res.json(hit.data);
      return;
    }
    const text = decodePmd(await fs.readFile(entry.filePath));
    const data = JSON.parse(await readPmdViewInWorker(text)) as PmdViewData;
    cache.delete(docId);
    cache.set(docId, { path: entry.filePath, mtimeMs: stat.mtimeMs, size: stat.size, data });
    if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value as string);
    res.json(data);
  } catch {
    // The body is open and editable whatever this read finds; the editor
    // draws it without the style's breaks or the form's values.
    res.json(EMPTY);
  }
}
