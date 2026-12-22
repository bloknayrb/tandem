import type { Request, Response } from "express";
import { getOpenDocs } from "../../documents/registry.js";
import { decodePmd } from "../../file-io/pmd-adapter.js";
import { drawPage, dropPages, layOut, layoutKey, PmdPagesError } from "../../file-io/pmd-pages.js";
import type { LaidOut } from "../../file-io/pmd-pages-worker.js";
import { mayReadOwnWindowSetting, type OwnWindowPolicy } from "../../models/own-window.js";
import { findPmd, type OpenPmd, readPmdBytes } from "./pmd-view.js";

/**
 * GET /api/pmd/pages?documentId= — an open `.pmd` laid out into real pages
 * (LAYOUT.md), from the file on disk: how many, their size and labels, and
 * the problems that stop or warn about the layout. Answers `key`, which names
 * this layout.
 *
 * GET /api/pmd/page?documentId=&key=&n= — page `n` (from 0) of that layout,
 * as checked SVG inside JSON (never as an `image/svg+xml` response, so the
 * route itself can never be opened as a document). A `key` that is no longer
 * the document's answers 409, and the editor asks for the pages again.
 *
 * Both are for the editor alone: not an AI surface (no MCP tool or channel
 * route reads them), loopback-only like `/api/pmd/view`, and answered only to
 * Tandem's own window (`mayReadOwnWindowSetting`), because a layout costs a
 * worker's time and the shared CORS allowlist would let a page on another
 * local port start one. The file is read from the path the registry holds,
 * never one the caller names.
 */

interface Current {
  path: string;
  mtimeMs: number;
  size: number;
  key: string;
  laidOut: LaidOut;
}

const current = new Map<string, Current>();
const inflight = new Map<string, Promise<Current | "too-large">>();

export function clearPmdPagesState(): void {
  for (const c of current.values()) dropPages(c.key);
  current.clear();
  inflight.clear();
}

/** Forget the layouts of documents no longer open: their pages are the user's content. */
function forgetClosed(): void {
  const open = new Set([...getOpenDocs().values()].map((d) => d.id));
  for (const [id, c] of current) {
    if (open.has(id)) continue;
    dropPages(c.key);
    current.delete(id);
  }
}

function front(req: Request, res: Response, policy: OwnWindowPolicy | undefined): OpenPmd | null {
  forgetClosed();
  if (!policy || !mayReadOwnWindowSetting(policy, req)) {
    res.setHeader("Cache-Control", "no-store");
    res
      .status(403)
      .json({ error: "FORBIDDEN", message: "Only Tandem's own window can ask for pages." });
    return null;
  }
  const entry = findPmd(req, res);
  if (!entry) return null;
  if (entry.source !== "file") {
    res.status(404).json({ error: "NOT_FOUND", message: "An uploaded file has no pages yet." });
    return null;
  }
  return entry;
}

/** The document's layout of the file as it is on disk now, laid out again only when it changed. */
function load(entry: OpenPmd): Promise<Current | "too-large"> {
  const running = inflight.get(entry.id);
  if (running) return running;
  const job = (async () => {
    const read = await readPmdBytes(entry.filePath);
    if (read === "too-large") return "too-large" as const;
    const was = current.get(entry.id);
    const { mtimeMs, size } = read.stat;
    if (was && was.path === entry.filePath && was.mtimeMs === mtimeMs && was.size === size)
      return was;
    const text = decodePmd(read.bytes);
    const key = await layoutKey(text);
    const laidOut = was?.key === key ? was.laidOut : await layOut(key, text);
    if (was && was.key !== key) dropPages(was.key);
    const next = { path: entry.filePath, mtimeMs, size, key, laidOut };
    // A short read (mtime NaN) is answered but never kept.
    if (!Number.isNaN(mtimeMs)) current.set(entry.id, next);
    return next;
  })();
  inflight.set(entry.id, job);
  const clear = () => {
    if (inflight.get(entry.id) === job) inflight.delete(entry.id);
  };
  job.then(clear, clear);
  return job;
}

function failed(res: Response, err: unknown): void {
  const failure = err instanceof PmdPagesError ? err.failure : "unavailable";
  // The file's own failure (its layout trapped, ran out of time or drew
  // something unexpected) is 422; anything else may pass, and is 503.
  const own = ["trap", "time", "too-large", "bad-output", "not-pmd"].includes(failure);
  res
    .status(own ? 422 : 503)
    .json({ error: own ? "CANNOT_LAY_OUT" : "UNAVAILABLE", reason: failure });
}

export function makePmdPagesHandler(policy: OwnWindowPolicy | undefined) {
  return async (req: Request, res: Response): Promise<void> => {
    const entry = front(req, res, policy);
    if (!entry) return;
    try {
      const c = await load(entry);
      if (c === "too-large") {
        res.status(413).json({ error: "FILE_TOO_LARGE", message: "The file is too large." });
        return;
      }
      const { info, hadLayout, replacedImages } = c.laidOut;
      res.json({ key: c.key, ...info, hadLayout, replacedImages });
    } catch (err) {
      failed(res, err);
    }
  };
}

export function makePmdPageHandler(policy: OwnWindowPolicy | undefined) {
  return async (req: Request, res: Response): Promise<void> => {
    const entry = front(req, res, policy);
    if (!entry) return;
    const key = typeof req.query.key === "string" ? req.query.key : "";
    const n = Number(typeof req.query.n === "string" ? req.query.n : "");
    if (!/^[0-9a-f]{64}:[0-9a-f]{16}$/.test(key) || !Number.isInteger(n) || n < 0) {
      res.status(400).json({ error: "BAD_REQUEST", message: "key and n are required." });
      return;
    }
    try {
      // A stat, and the kept layout when the file is unchanged.
      const c = await load(entry);
      if (c === "too-large" || c.key !== key) {
        res
          .status(409)
          .json({ error: "STALE", message: "The file changed; ask for its pages again." });
        return;
      }
      if (n >= c.laidOut.info.pages) {
        res.status(404).json({ error: "NOT_FOUND", message: "No such page." });
        return;
      }
      const svg = await drawPage(key, n).catch(async (err) => {
        // Pushed out of the worker by another file's layout, or the worker restarted.
        if (!(err instanceof PmdPagesError) || !["gone", "crashed", "time"].includes(err.failure))
          throw err;
        const read = await readPmdBytes(entry.filePath);
        if (read === "too-large") throw new PmdPagesError("gone");
        const text = decodePmd(read.bytes);
        if ((await layoutKey(text)) !== key) throw new PmdPagesError("gone");
        await layOut(key, text);
        return drawPage(key, n);
      });
      res.json({ svg });
    } catch (err) {
      if (err instanceof PmdPagesError && err.failure === "gone") {
        res
          .status(409)
          .json({ error: "STALE", message: "The file changed; ask for its pages again." });
        return;
      }
      failed(res, err);
    }
  };
}
