import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { Request, Response } from "express";
import { MAX_FILE_SIZE } from "../../../shared/constants.js";
import {
  DEFAULT_BREAK_RULES,
  PMD_ASSET_ID,
  type PmdImageType,
  type PmdViewData,
} from "../../../shared/pmd/view-data.js";
import { isLoopback } from "../../auth/middleware.js";
import { getOpenDocs } from "../../documents/registry.js";
import { PmdWorkerRefusal, readPmdViewInWorker } from "../../file-io/md-parse.js";
import type { PmdViewPayload } from "../../file-io/md-parse-worker.js";
import { decodePmd } from "../../file-io/pmd-adapter.js";

/**
 * GET /api/pmd/view?documentId= — what the editor draws from an open `.pmd`'s
 * non-body sections: the style's page breaks, the form's values, the meta's
 * `lang` and the manifest of its drawable image assets
 * (`src/shared/pmd/view-data.ts`).
 *
 * GET /api/pmd/asset?documentId=&id=&v= — one of those image assets' bytes,
 * by the version (`v`, a hash of the bytes) the manifest named.
 *
 * Those sections never enter the Y.Doc and Tandem never edits them (a save
 * merges only the body into the file on disk), so the file on disk is their
 * current state. They are read from the path the registry holds for the
 * document, never one the caller names, in the worker (which also checks each
 * image: `file-io/pmd/assets.ts`), and cached per document until the file's
 * size or mtime changes. One parse fills both caches; the assets' bytes are
 * held in one LRU across documents (`MAX_ASSET_BYTES`), and a request whose
 * bytes were pushed out parses the file again.
 *
 * These routes are for the editor alone. They are not an AI surface: no MCP
 * tool or channel route reads them (`tests/server/pmd-view-route.test.ts`).
 *
 * Loopback-only, like `/api/document/raw`: form values and images are the
 * user's content.
 *
 * The read is bounded before it happens, like every other read of a document
 * (#1982): opened non-blocking (a FIFO swapped in at the path cannot park a
 * thread), refused unless a regular file within `MAX_FILE_SIZE`, sized from
 * the opened handle. Any failure answers non-2xx, never the default view, so
 * the editor keeps what it drew rather than wiping it on a busy parse queue.
 */

interface Stamp {
  path: string;
  mtimeMs: number;
  size: number;
}

interface Cached extends Stamp {
  /** Null when the parse failed: not tried again until the file changes. */
  data: PmdViewData | null;
}

interface CachedBytes extends Stamp {
  assets: Map<string, Buffer>;
  total: number;
}

const cache = new Map<string, Cached>();
/** One read and parse at a time per document: concurrent requests share its outcome. */
const inflight = new Map<string, Promise<Loaded>>();
const bytesCache = new Map<string, CachedBytes>();
/** A handful of open `.pmd` tabs at most; the oldest entry goes first. */
const MAX_CACHED = 32;
/** Decoded asset bytes held across every document; the least recently used go first. */
export const MAX_ASSET_BYTES = 64 * 1024 * 1024;

const EMPTY: PmdViewData = { breaks: [...DEFAULT_BREAK_RULES], numbers: [], form: {} };

/** A fixed table: the response's type never comes from the file. */
const CONTENT_TYPE: Record<PmdImageType, string> = {
  "image/png": "image/png",
  "image/jpeg": "image/jpeg",
  "image/gif": "image/gif",
  "image/webp": "image/webp",
};
const ASSET_VERSION = /^[0-9a-f]{16}$/;

/** The file version whose last parse failed for no reason of its own, per document. */
const failedOnce = new Map<string, string>();

export function clearPmdViewCache(): void {
  cache.clear();
  failedOnce.clear();
  inflight.clear();
  bytesCache.clear();
}

/** Whether `id` is still an open document: a parse that outlives its tab caches nothing. */
function isOpen(id: string): boolean {
  return [...getOpenDocs().values()].some((d) => d.id === id);
}

/**
 * Drop the entries of documents no longer open: one can hold a form's values
 * or images, which may be personal, so it goes at the next request rather
 * than when others push it out.
 */
function forgetClosed(): void {
  const open = new Set([...getOpenDocs().values()].map((d) => d.id));
  for (const key of cache.keys()) if (!open.has(key)) cache.delete(key);
  for (const key of bytesCache.keys()) if (!open.has(key)) bytesCache.delete(key);
  for (const key of failedOnce.keys()) if (!open.has(key)) failedOnce.delete(key);
}

export type OpenPmd = { id: string; filePath: string; source: string };

/** The shared front of these routes and the pages routes: the open `.pmd` the request names, or an answer sent. */
export function findPmd(req: Request, res: Response): OpenPmd | null {
  res.setHeader("Cache-Control", "no-store");
  forgetClosed();
  if (!isLoopback(req.socket.remoteAddress)) {
    res.status(403).json({ error: "FORBIDDEN", message: "Loopback only." });
    return null;
  }
  const docId = typeof req.query.documentId === "string" ? req.query.documentId : null;
  if (!docId) {
    res.status(400).json({ error: "BAD_REQUEST", message: "documentId is required." });
    return null;
  }
  // Found by comparing ids over the registry's values, as compare.ts does, so
  // nothing derived from the request reaches the path read below (CodeQL
  // js/path-injection; compare.ts alert 252).
  const safeId = path.basename(docId);
  const entry = [...getOpenDocs().values()].find((d) => d.id === safeId);
  if (!entry) {
    res.status(404).json({ error: "NOT_FOUND", message: "Document is not open." });
    return null;
  }
  if (entry.format !== "pmd") {
    res.status(400).json({ error: "BAD_REQUEST", message: "Not a Portable Markdown document." });
    return null;
  }
  return entry;
}

/**
 * A failure that won't pass: the file is gone or is not a regular file. Any
 * other (a busy parse queue, a file another program holds open, which Windows
 * reports as EBUSY, EPERM or EACCES, a network mount's EIO, a worker that
 * exited) is worth the editor's retry. (A file's own failed parse is not an
 * error here: `parse` answers it as "no view", and the route as 404.)
 */
const PERMANENT = new Set(["ENOENT", "ENOTDIR", "EISDIR", "ELOOP", "ENAMETOOLONG", "ENOTREG"]);
function isPermanent(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && PERMANENT.has(code);
}

function unavailable(res: Response): void {
  // A busy parse queue, a read error or a file that is no longer a `.pmd`.
  // The editor keeps what it drew; the body stays open and editable.
  res
    .status(503)
    .json({ error: "UNAVAILABLE", message: "Could not read the file's other sections." });
}

export async function handleGetPmdView(req: Request, res: Response): Promise<void> {
  const entry = findPmd(req, res);
  if (!entry) return;
  // An upload has no file to read its other sections from.
  if (entry.source !== "file") {
    res.json(EMPTY);
    return;
  }
  try {
    const loaded = await load(entry, false);
    if (loaded === "too-large") {
      res.status(413).json({ error: "FILE_TOO_LARGE", message: "The file is too large." });
      return;
    }
    if (!loaded.data) throw new Error("parse failed for this version of the file");
    res.json(loaded.data);
  } catch {
    unavailable(res);
  }
}

/**
 * The asset route's own headers, and its refusal of another site's `<img>`:
 * true when the request may go on.
 */
function assetGuard(req: Request, res: Response): boolean {
  // The bytes are a stranger's: never sniffed into another type, never a
  // document of their own, never embedded by another site's page.
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox; frame-ancestors 'none'");
  res.setHeader("X-Frame-Options", "DENY");
  // The editor's own fetch is CORS mode (or same-origin). An `<img>` on any
  // other page, another loopback port included, is a no-cors request from
  // another origin: refused before any work. (A CORS fetch from a localhost
  // origin is answered, as every /api GET is under the CORS allowlist, and
  // the view route already gives the same page the manifest: the bytes are
  // no more exposed than the rest of the open document.) A browser that sends no
  // Sec-Fetch headers gets past this, and CORP still keeps the bytes from it.
  const site = req.headers["sec-fetch-site"];
  if (req.headers["sec-fetch-mode"] === "no-cors" && site !== undefined && site !== "same-origin") {
    res.setHeader("Cache-Control", "no-store");
    res.status(403).json({ error: "FORBIDDEN", message: "Not for another site." });
    return false;
  }
  return true;
}

/** The asset id and version the request names, or null when either is malformed. */
function assetQuery(req: Request): { id: string; v: string } | null {
  const id = typeof req.query.id === "string" ? req.query.id : "";
  const v = typeof req.query.v === "string" ? req.query.v : "";
  return PMD_ASSET_ID.test(id) && ASSET_VERSION.test(v) ? { id, v } : null;
}

export async function handleGetPmdAsset(req: Request, res: Response): Promise<void> {
  if (!assetGuard(req, res)) return;
  const entry = findPmd(req, res);
  if (!entry) return;
  const q = assetQuery(req);
  if (!q) {
    res.status(400).json({ error: "BAD_REQUEST", message: "id and v are required." });
    return;
  }
  const { id, v } = q;
  const notFound = () =>
    res.status(404).json({ error: "NOT_FOUND", message: "No such image in this version." });
  // An upload draws no images (its view has no manifest).
  if (entry.source !== "file") {
    notFound();
    return;
  }
  try {
    const loaded = await load(entry, true);
    if (loaded === "too-large") {
      res.status(413).json({ error: "FILE_TOO_LARGE", message: "The file is too large." });
      return;
    }
    // A version of the file that could not be read has no images: not worth a retry.
    const asset = loaded.data?.assets?.find((a) => a.id === id && a.v === v);
    const bytes = asset ? loaded.bytes?.get(id) : undefined;
    if (!asset) {
      notFound();
      return;
    }
    if (!bytes) throw new Error("asset bytes missing");
    res.setHeader("Content-Type", CONTENT_TYPE[asset.type]);
    res.setHeader("Content-Length", String(bytes.length));
    res.status(200).end(bytes);
  } catch (err) {
    // A file that is gone has no images to give; anything else may pass, and
    // a 404 would keep the image as its description until the file changes.
    // (A file whose own parse failed is answered above, from the cache.)
    if (isPermanent(err)) notFound();
    else unavailable(res);
  }
}

type Loaded = "too-large" | { data: PmdViewData | null; bytes: Map<string, Buffer> | null };

/** Whether `loaded` answers a request that does or doesn't need the assets' bytes. */
function serves(loaded: Loaded, needBytes: boolean): boolean {
  if (loaded === "too-large" || !needBytes || loaded.bytes) return true;
  return (loaded.data?.assets?.length ?? 0) === 0;
}

/**
 * The file's view (and, with `needBytes`, its assets' bytes), from the caches
 * or one read and parse. A document's images are asked for at once, so one
 * job per document covers the read and the parse, and a request that finds a
 * job running shares its outcome, failure included, rather than reading the
 * file again. Only a job that answered without the bytes this request needs
 * (a cache hit for the view) is followed by one of its own.
 */
async function load(entry: OpenPmd, needBytes: boolean): Promise<Loaded> {
  const running = inflight.get(entry.id);
  if (running) {
    const shared = await running;
    if (serves(shared, needBytes)) return shared;
    return load(entry, needBytes);
  }
  const job = readAndParse(entry, needBytes);
  inflight.set(entry.id, job);
  try {
    return await job;
  } finally {
    if (inflight.get(entry.id) === job) inflight.delete(entry.id);
  }
}

async function readAndParse(entry: OpenPmd, needBytes: boolean): Promise<Loaded> {
  const read = await readBounded(entry.filePath, entry.id, needBytes);
  if (read === "too-large" || "data" in read) return read;
  return parse(entry, read.bytes, read.stat);
}

async function parse(
  entry: OpenPmd,
  fileBytes: Buffer,
  stat: { mtimeMs: number; size: number },
): Promise<Loaded> {
  // A short read's stamp never matches: nothing read from it is cached.
  const cacheable = !Number.isNaN(stat.mtimeMs);
  try {
    const payload = JSON.parse(await readPmdViewInWorker(decodePmd(fileBytes))) as PmdViewPayload;
    const bytes = new Map<string, Buffer>();
    for (const a of payload.view.assets ?? []) {
      const b64 = payload.base64[a.id];
      if (typeof b64 === "string") bytes.set(a.id, Buffer.from(b64, "base64"));
    }
    if (cacheable && isOpen(entry.id)) {
      remember(entry.id, entry.filePath, stat, payload.view);
      rememberBytes(entry.id, entry.filePath, stat, bytes);
    }
    return { data: payload.view, bytes };
  } catch (err) {
    // A file whose own parse failed (the worker refused it, or it hit a
    // parse limit: time or memory) is not parsed again until it changes, so a
    // refetch on each focus cannot keep the queue busy: answered as "no view"
    // now and from the cache later. A busy queue or a short read of a file
    // mid-write is not the file's fault, and is always worth trying again.
    const busy = (err as { code?: unknown } | null)?.code === "PARSE_BUSY";
    if (!cacheable || busy) throw err;
    // Not the file's fault, as far as can be told (a worker that exited, a
    // reply that won't parse): one more try for this version, then treated
    // as the file's own, so a focus refetch cannot start a worker every time.
    const key = `${entry.filePath}\u0000${stat.mtimeMs}\u0000${stat.size}`;
    if (!ownFailure(err) && failedOnce.get(entry.id) !== key) {
      failedOnce.set(entry.id, key);
      throw err;
    }
    failedOnce.delete(entry.id);
    if (isOpen(entry.id)) remember(entry.id, entry.filePath, stat, null);
    return { data: null, bytes: null };
  }
}

/** A failure of the file's own parse, which the same bytes would meet again. */
function ownFailure(err: unknown): boolean {
  if (err instanceof PmdWorkerRefusal) return true;
  const code = (err as { code?: unknown } | null)?.code;
  return code === "FILE_TOO_LARGE" || code === "FORMAT_ERROR";
}

function sameFile(
  hit: Stamp | undefined,
  filePath: string,
  stat: { mtimeMs: number; size: number },
) {
  return !!hit && hit.path === filePath && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size;
}

function remember(
  id: string,
  filePath: string,
  stat: { mtimeMs: number; size: number },
  data: PmdViewData | null,
): void {
  cache.delete(id);
  cache.set(id, { path: filePath, mtimeMs: stat.mtimeMs, size: stat.size, data });
  if (cache.size > MAX_CACHED) {
    const oldest = cache.keys().next().value as string;
    cache.delete(oldest);
    // Bytes are served only beside their view: without it they can never be read.
    bytesCache.delete(oldest);
  }
}

function rememberBytes(
  id: string,
  filePath: string,
  stat: { mtimeMs: number; size: number },
  assets: Map<string, Buffer>,
): void {
  bytesCache.delete(id);
  if (assets.size === 0) return;
  let total = 0;
  for (const b of assets.values()) total += b.length;
  bytesCache.set(id, { path: filePath, mtimeMs: stat.mtimeMs, size: stat.size, assets, total });
  let held = 0;
  for (const e of bytesCache.values()) held += e.total;
  // The newest entry stays even alone past the cap: one file's assets fit in `MAX_FILE_SIZE`.
  for (const [key, e] of bytesCache) {
    if (held <= MAX_ASSET_BYTES || key === id) break;
    bytesCache.delete(key);
    held -= e.total;
  }
}

/**
 * The cached view (and held bytes) when the file is unchanged, or null to
 * read it. Bytes are wanted only from a view that lists assets; pushed out,
 * the file is parsed again.
 */
function cachedHit(
  docId: string,
  filePath: string,
  stat: { mtimeMs: number; size: number },
  needBytes: boolean,
): { data: PmdViewData | null; bytes: Map<string, Buffer> | null } | null {
  const hit = cache.get(docId);
  if (!hit || !sameFile(hit, filePath, stat)) return null;
  // Used: to the back of the view LRU, whose eviction also drops the bytes.
  cache.delete(docId);
  cache.set(docId, hit);
  const held = bytesCache.get(docId);
  const bytes = held && sameFile(held, filePath, stat) ? held.assets : null;
  if (held && bytes) {
    // Used: to the back of the LRU.
    bytesCache.delete(docId);
    bytesCache.set(docId, held);
  }
  if (needBytes && !bytes && (hit.data?.assets?.length ?? 0) > 0) return null;
  return { data: hit.data, bytes };
}

/** The whole file through the open handle, sized from its stat. */
async function readAll(
  handle: fs.FileHandle,
  stat: { mtimeMs: number; size: number },
): Promise<{ bytes: Buffer; stat: { mtimeMs: number; size: number } }> {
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
}

/** A `.pmd`'s bytes and stamp, read within the cap as the view's own read is (the pages route). */
export function readPmdBytes(
  filePath: string,
): Promise<{ bytes: Buffer; stat: { mtimeMs: number; size: number } } | "too-large"> {
  return readWithin<never>(filePath, () => null);
}

/** The cached answer when the file is unchanged, else its bytes read within the cap. */
function readBounded(filePath: string, docId: string, needBytes: boolean) {
  return readWithin(filePath, (stat) => cachedHit(docId, filePath, stat, needBytes));
}

/** `hit`'s answer for the opened file's stat, else its bytes read within the cap. */
export async function readWithin<T>(
  filePath: string,
  hit: (stat: { mtimeMs: number; size: number }) => T | null,
): Promise<T | { bytes: Buffer; stat: { mtimeMs: number; size: number } } | "too-large"> {
  // O_NONBLOCK is undefined on Windows, where FIFOs at a path do not arise.
  const handle = await fs.open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw Object.assign(new Error("not a file"), { code: "ENOTREG" });
    const cached = hit(stat);
    if (cached) return cached;
    if (stat.size > MAX_FILE_SIZE) return "too-large";
    return await readAll(handle, stat);
  } finally {
    await handle.close();
  }
}
