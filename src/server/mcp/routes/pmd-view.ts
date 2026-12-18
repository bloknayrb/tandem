import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { Request, Response } from "express";
import { MAX_FILE_SIZE } from "../../../shared/constants.js";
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
 *
 * The read is bounded before it happens, like every other read of a document
 * (#1982): opened non-blocking (a FIFO swapped in at the path cannot park a
 * thread), refused unless a regular file within `MAX_FILE_SIZE`, sized from
 * the opened handle. Any failure answers non-2xx, never the default view, so
 * the editor keeps what it drew rather than wiping it on a busy parse queue.
 */

interface Cached {
  path: string;
  mtimeMs: number;
  size: number;
  /** Null when the parse failed: not tried again until the file changes. */
  data: PmdViewData | null;
}

const cache = new Map<string, Cached>();
/** A handful of open `.pmd` tabs at most; the oldest entry goes first. */
const MAX_CACHED = 32;

const EMPTY: PmdViewData = { breaks: [...DEFAULT_BREAK_RULES], form: {} };

export function clearPmdViewCache(): void {
  cache.clear();
}

/**
 * Drop the entries of documents no longer open: one can hold a form's values,
 * which may be personal, so it goes at the next request rather than when 32
 * others push it out.
 */
function forgetClosed(): void {
  const open = new Set([...getOpenDocs().values()].map((d) => d.id));
  for (const key of cache.keys()) if (!open.has(key)) cache.delete(key);
}

export async function handleGetPmdView(req: Request, res: Response): Promise<void> {
  res.setHeader("Cache-Control", "no-store");
  forgetClosed();
  if (!isLoopback(req.socket.remoteAddress)) {
    res.status(403).json({ error: "FORBIDDEN", message: "Loopback only." });
    return;
  }
  const docId = typeof req.query.documentId === "string" ? req.query.documentId : null;
  if (!docId) {
    res.status(400).json({ error: "BAD_REQUEST", message: "documentId is required." });
    return;
  }
  // Found by comparing ids over the registry's values, as compare.ts does, so
  // nothing derived from the request reaches the path read below (CodeQL
  // js/path-injection; compare.ts alert 252).
  const safeId = path.basename(docId);
  const entry = [...getOpenDocs().values()].find((d) => d.id === safeId);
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
  let stat: { mtimeMs: number; size: number } | null = null;
  try {
    const read = await readBounded(entry.filePath, entry.id);
    if (read === "too-large") {
      res.status(413).json({ error: "FILE_TOO_LARGE", message: "The file is too large." });
      return;
    }
    if ("data" in read) {
      if (!read.data) throw new Error("parse failed for this version of the file");
      res.json(read.data);
      return;
    }
    stat = read.stat;
    const data = JSON.parse(await readPmdViewInWorker(decodePmd(read.bytes))) as PmdViewData;
    remember(entry.id, entry.filePath, stat, data);
    res.json(data);
  } catch (err) {
    // A file whose own parse failed (its own timeout included) is not parsed
    // again until it changes, so a refetch on each focus cannot keep the queue
    // busy. A busy queue (`PARSE_BUSY`) is someone else's work: try again later.
    const busy = (err as { code?: unknown } | null)?.code === "PARSE_BUSY";
    if (stat && !busy) remember(entry.id, entry.filePath, stat, null);
    // A busy parse queue, a read error or a file that is no longer a `.pmd`.
    // The editor keeps what it drew; the body stays open and editable.
    res
      .status(503)
      .json({ error: "UNAVAILABLE", message: "Could not read the file's other sections." });
  }
}

function remember(
  id: string,
  filePath: string,
  stat: { mtimeMs: number; size: number },
  data: PmdViewData | null,
): void {
  cache.delete(id);
  cache.set(id, { path: filePath, mtimeMs: stat.mtimeMs, size: stat.size, data });
  if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value as string);
}

/** The cached answer when the file is unchanged, else its bytes read within the cap. */
async function readBounded(
  filePath: string,
  docId: string,
): Promise<
  | { data: PmdViewData | null }
  | { bytes: Buffer; stat: { mtimeMs: number; size: number } }
  | "too-large"
> {
  // O_NONBLOCK is undefined on Windows, where FIFOs at a path do not arise.
  const handle = await fs.open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("not a file");
    const hit = cache.get(docId);
    if (hit && hit.path === filePath && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
      return { data: hit.data };
    }
    if (stat.size > MAX_FILE_SIZE) return "too-large";
    const bytes = Buffer.alloc(stat.size);
    let n = 0;
    // One read may return short (network filesystems, interrupted reads).
    while (n < bytes.length) {
      const r = await handle.read(bytes, n, bytes.length - n, n);
      if (r.bytesRead === 0) break;
      n += r.bytesRead;
    }
    // Short: the file shrank after the stat. Answer what was read, but never cache it.
    const key = n < bytes.length ? { mtimeMs: Number.NaN, size: -1 } : stat;
    return { bytes: bytes.subarray(0, n), stat: key };
  } finally {
    await handle.close();
  }
}
