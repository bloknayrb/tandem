import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import * as Y from "yjs";
import { Y_MAP_DOCUMENT_META, Y_MAP_EXTERNAL_CONFLICT } from "../../../shared/constants.js";
import { keptAnswers } from "../../documents/pmd-kept-answers.js";
import { getOpenDocs } from "../../documents/registry.js";
import { yDocToMdast } from "../../file-io/mdast-ydoc.js";
import type { EditorBlocks } from "../../file-io/pmd/block-runs.js";
import type { FormAnswer } from "../../file-io/pmd/form-answers.js";
import { decodePmd } from "../../file-io/pmd-adapter.js";
import { editorBlocks } from "../../file-io/pmd-block-text.js";
import { offeredEngines, runsOffered } from "../../file-io/pmd-fonts-offered.js";
import {
  drawPage,
  dropPages,
  layOut,
  layOutLive,
  layoutKey,
  PmdPagesError,
} from "../../file-io/pmd-pages.js";
import type { LaidOut } from "../../file-io/pmd-pages-worker.js";
import { readWithin } from "../../file-io/regular-file.js";
import { mayReadOwnWindowSetting, type OwnWindowPolicy } from "../../models/own-window.js";
import { changesOf } from "../../yjs/content-changes.js";
import { getDocument } from "../../yjs/provider.js";
import { findPmd, type OpenPmd, readPmdBytes } from "./pmd-view.js";

/**
 * GET /api/pmd/pages?documentId= — an open `.pmd` laid out into real pages
 * (LAYOUT.md), from the file on disk: how many, their size and labels, and
 * the problems that stop or warn about the layout. Answers `key`, which names
 * this layout.
 *
 * With `live=1&sv=` it lays out instead the text a save would write now (the
 * file merged with the editor's unsaved edits), once the server's copy of the
 * document holds every change of the state vector `sv` (base64url, the
 * editor's); until then it answers `behind: true`. When the edits cannot be
 * merged (a save would refuse) it answers the file's own pages, with
 * `unmerged: true`.
 *
 * GET /api/pmd/page?documentId=&key=&n= — page `n` (from 0) of a layout the
 * document holds (its file's, or its live one), as checked SVG inside JSON (never as an `image/svg+xml` response, so the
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

export interface Live {
  doc: Y.Doc;
  changes: number;
  path: string;
  mtimeMs: number;
  size: number;
  key: string;
  laidOut: LaidOut;
  /** What it was merged from, to lay it out again if the worker lost it. */
  diskText: string;
  editedJson: string;
  kept: readonly FormAnswer[];
  hits: boolean;
  /**
   * The editor's blocks the runs were matched against, and the token the
   * worker keeps them under (ADR-063 rule 3): only while runs are offered and
   * hits are on. The window never holds the token.
   */
  runs?: { token: string; editor: EditorBlocks };
}

const current = new Map<string, Current>();
const inflight = new Map<string, Promise<Current | "too-large">>();
const live = new Map<string, Live>();
type LiveAnswer = Live | "too-large" | "unmerged";
/** Each document's live job, and the change count it was started for. */
const inflightLive = new Map<string, { doc: Y.Doc; changes: number; job: Promise<LiveAnswer> }>();

/**
 * Largest state vector compared, base64url: a few hundred clients, and short
 * enough that the request line stays under Node's header limit. A document
 * whose vector has grown past it (many reloads, each a new client) is answered
 * with its file's pages rather than refused.
 */
export const MAX_SV_CHARS = 8_000;

export function clearPmdPagesState(): void {
  for (const c of current.values()) dropPages(c.key);
  for (const l of live.values()) dropPages(l.key);
  current.clear();
  live.clear();
  inflight.clear();
  inflightLive.clear();
}

/** Drop a kept layout unless another entry still draws from it (one text, one key). */
function release(key: string): void {
  for (const c of current.values()) if (c.key === key) return;
  for (const l of live.values()) if (l.key === key) return;
  dropPages(key);
}

/** Forget the layouts of documents no longer open: their pages are the user's content. */
function forgetClosed(): void {
  const open = new Set([...getOpenDocs().values()].map((d) => d.id));
  for (const map of [current, live] as Map<string, { key: string }>[]) {
    for (const [id, c] of map) {
      if (open.has(id)) continue;
      map.delete(id);
      release(c.key);
    }
  }
}

/** Whether `doc` holds every change `sv` names; null for a vector that does not decode. */
export function covers(doc: Y.Doc, sv: string): boolean | null {
  let theirs: Map<number, number>;
  try {
    theirs = Y.decodeStateVector(Buffer.from(sv, "base64url"));
  } catch {
    return null;
  }
  const ours = Y.decodeStateVector(Y.encodeStateVector(doc));
  for (const [client, clock] of theirs) if ((ours.get(client) ?? 0) < clock) return false;
  return true;
}

/**
 * The document `id` once it holds every change of the editor's state vector
 * `sv`, or null when this answered for it: not loaded yet, a vector that
 * doesn't decode, or `{ behind: true }`, after which the window asks again. A
 * vector past `MAX_SV_CHARS` is not compared.
 */
export function caughtUpDoc(res: Response, id: string, sv: string): Y.Doc | null {
  const doc = getDocument(id);
  if (!doc) {
    // The room is not loaded yet (just after a restart) or is being swapped.
    res.status(503).json({ error: "UNAVAILABLE", reason: "not-loaded" });
    return null;
  }
  const covered = sv.length > MAX_SV_CHARS ? true : covers(doc, sv);
  if (covered) return doc;
  if (covered === null) {
    res.status(400).json({ error: "BAD_REQUEST", message: "A state vector is required." });
  } else {
    res.json({ behind: true });
  }
  return null;
}

/** The own-window test, then the open `.pmd` the request names, if it has a file. */
export function front(
  req: Request,
  res: Response,
  policy: OwnWindowPolicy | undefined,
  refusal = "Only Tandem's own window can ask for pages.",
): OpenPmd | null {
  forgetClosed();
  if (!policy || !mayReadOwnWindowSetting(policy, req)) {
    res.setHeader("Cache-Control", "no-store");
    res.status(403).json({ error: "FORBIDDEN", message: refusal });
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
    const was = current.get(entry.id);
    // A stat answers when the file is unchanged: no page draw reads the whole file.
    const read = await readWithin(entry.filePath, (st) =>
      was && was.path === entry.filePath && was.mtimeMs === st.mtimeMs && was.size === st.size
        ? was
        : null,
    );
    if (read === "too-large") return "too-large" as const;
    if (read === was) return was;
    const { bytes, stat } = read as { bytes: Buffer; stat: { mtimeMs: number; size: number } };
    const { mtimeMs, size } = stat;
    const text = decodePmd(bytes);
    const key = await layoutKey(text);
    const laidOut = was?.key === key ? was.laidOut : await layOut(key, text);
    const next = { path: entry.filePath, mtimeMs, size, key, laidOut };
    // A short read (mtime NaN) is answered but never kept.
    if (!Number.isNaN(mtimeMs)) current.set(entry.id, next);
    // Not dropped while the live layout still draws from it.
    if (was && was.key !== key) release(was.key);
    return next;
  })();
  inflight.set(entry.id, job);
  const clear = () => {
    if (inflight.get(entry.id) === job) inflight.delete(entry.id);
  };
  job.then(clear, clear);
  return job;
}

/**
 * The document laid out as a save would write it now (see the header). A job
 * already running for this document answers only if it was started with
 * every change the server holds now; otherwise this one waits for it and
 * merges again, so a request never gets a layout older than its own edits.
 */
function loadLive(entry: OpenPmd, doc: Y.Doc): Promise<LiveAnswer> {
  const changes = changesOf(doc);
  const running = inflightLive.get(entry.id);
  if (running && running.doc === doc && running.changes === changes) return running.job;
  const before = running ? running.job.then(noop, noop) : Promise.resolve();
  const job = before.then(() => mergeLive(entry, doc));
  inflightLive.set(entry.id, { doc, changes, job });
  const clear = () => {
    if (inflightLive.get(entry.id)?.job === job) inflightLive.delete(entry.id);
  };
  job.then(clear, clear);
  return job;
}

const noop = () => undefined;

/**
 * The editor's blocks to match a live job's runs against, under a new token
 * per merge, while runs are offered. The worker drops this document's last
 * token, so edits that keep the text do not pile up tokens (or evict another
 * document's).
 */
function runsWanted(was: Live | undefined, doc: Y.Doc) {
  if (!runsOffered()) return undefined;
  const drop = was?.doc === doc ? was.runs?.token : undefined;
  return { token: randomUUID(), editor: editorBlocks(doc), ...(drop ? { drop } : {}) };
}

async function mergeLive(entry: OpenPmd, doc: Y.Doc): Promise<LiveAnswer> {
  const changes = changesOf(doc);
  // Under a conflict the editor's text was not loaded from this file: its
  // blocks may not be the file's, so a click could land on the wrong one.
  // Part of the reuse test, since the conflict can clear with no edit.
  const hits = !doc.getMap(Y_MAP_DOCUMENT_META).get(Y_MAP_EXTERNAL_CONFLICT);
  const was = live.get(entry.id);
  const read = await readWithin(entry.filePath, (stat) =>
    was &&
    was.doc === doc &&
    was.changes === changes &&
    was.hits === hits &&
    was.path === entry.filePath &&
    was.mtimeMs === stat.mtimeMs &&
    was.size === stat.size
      ? was
      : null,
  );
  if (read === "too-large" || read === was) return read;
  const { bytes, stat } = read as { bytes: Buffer; stat: { mtimeMs: number; size: number } };
  // The tree, its change count and the conflict flag are read together, with
  // no await between, since edits may have arrived while the file was read.
  const merged = changesOf(doc);
  const mergedHits = !doc.getMap(Y_MAP_DOCUMENT_META).get(Y_MAP_EXTERNAL_CONFLICT);
  const editedJson = JSON.stringify(yDocToMdast(doc));
  const kept = keptAnswers(doc);
  // Read in the same step as the tree, so the runs match the text laid out.
  const runs = mergedHits ? runsWanted(was, doc) : undefined;
  const diskText = decodePmd(bytes);
  let made: { key: string; laidOut: LaidOut };
  try {
    made = await layOutLive(diskText, editedJson, mergedHits, runs, kept);
  } catch (err) {
    if (err instanceof PmdPagesError && err.failure === "cannot-merge") return "unmerged";
    throw err;
  }
  const { mtimeMs, size } = stat;
  const next: Live = {
    doc,
    changes: merged,
    path: entry.filePath,
    mtimeMs,
    size,
    ...made,
    diskText,
    editedJson,
    kept,
    hits: mergedHits,
    ...(runs ? { runs } : {}),
  };
  if (!Number.isNaN(stat.mtimeMs)) live.set(entry.id, next);
  else live.delete(entry.id);
  if (was && was.key !== next.key) release(was.key);
  return next;
}

export function failed(res: Response, err: unknown): void {
  const failure = err instanceof PmdPagesError ? err.failure : "unavailable";
  // Merged text or an answer past the size cap: too large, not unreadable.
  if (failure === "too-large") return tooLarge(res);
  // The file's own failure (its layout trapped, ran out of time or drew
  // something unexpected) is 422; anything else may pass, and is 503.
  const own = ["trap", "time", "bad-output", "not-pmd", "refused"].includes(failure);
  res
    .status(own ? 422 : 503)
    .json({ error: own ? "CANNOT_LAY_OUT" : "UNAVAILABLE", reason: failure });
}

/** Re-layouts running, by key: page requests that all find a key gone share one. */
const relayouts = new Map<string, Promise<string>>();

export function layOutOnce(key: string, again: () => Promise<string>): Promise<string> {
  const running = relayouts.get(key);
  if (running) return running;
  const job = again();
  relayouts.set(key, job);
  const clear = () => {
    if (relayouts.get(key) === job) relayouts.delete(key);
  };
  job.then(clear, clear);
  return job;
}

export function stale(res: Response): void {
  res.status(409).json({ error: "STALE", message: "The file changed; ask for its pages again." });
}

/**
 * The layout `key` names, if the document still holds it: its file's as it is
 * on disk now, or its live one while the file is unchanged since that merge.
 * `again` lays it out once more (the worker lost it) and answers the new key.
 */
export async function heldLayout(
  entry: OpenPmd,
  key: string,
): Promise<{ pages: number; job: string; again: () => Promise<string> } | null> {
  const l = live.get(entry.id);
  if (l?.key === key && l.path === entry.filePath) {
    const same = await readWithin(entry.filePath, (st) =>
      st.mtimeMs === l.mtimeMs && st.size === l.size ? true : null,
    );
    if (same !== true) return null;
    return {
      pages: l.laidOut.info.pages,
      job: liveJob(l),
      again: () => layOutLiveAgain(l),
    };
  }
  // A stat, and the kept layout when the file is unchanged.
  const c = await load(entry);
  if (c === "too-large" || c.key !== key) return null;
  return {
    pages: c.laidOut.info.pages,
    job: key,
    again: async () => {
      const read = await readPmdBytes(entry.filePath);
      if (read === "too-large") throw new PmdPagesError("gone");
      const text = decodePmd(read.bytes);
      const k = await layoutKey(text);
      if (k === key) await layOut(key, text);
      return k;
    },
  };
}

/**
 * The document's live layout, if it is still `key` and the file is unchanged
 * since its merge: the only layout runs are ever served from (ADR-063 rule
 * 1), never the disk one, which `heldLayout` falls back to.
 */
export async function liveLayout(entry: OpenPmd, key: string): Promise<Live | null> {
  const l = live.get(entry.id);
  if (l?.key !== key || l.path !== entry.filePath) return null;
  const same = await readWithin(entry.filePath, (st) =>
    st.mtimeMs === l.mtimeMs && st.size === l.size ? true : null,
  );
  return same === true && live.get(entry.id) === l ? l : null;
}

/** Whether `l` is still document `id`'s live layout (no file read). */
export function isLive(id: string, l: Live): boolean {
  return live.get(id) === l;
}

/**
 * The `layOutOnce` key for laying `l` out again: its runs token with its text
 * key, so the page, fonts and runs routes share one job for one live layout,
 * and never join another document's job for the same text.
 */
export function liveJob(l: Live): string {
  return l.runs ? `${l.key}#${l.runs.token}` : l.key;
}

/** Lay a live layout out again (the worker lost it), under its own runs token. */
export async function layOutLiveAgain(l: Live): Promise<string> {
  return (await layOutLive(l.diskText, l.editedJson, l.hits, l.runs, l.kept)).key;
}

function tooLarge(res: Response): void {
  res.status(413).json({ error: "FILE_TOO_LARGE", message: "The file is too large." });
}

function answer(res: Response, key: string, laidOut: LaidOut, isLive: boolean, unmerged = false) {
  const { hadLayout, replacedImages, kinds, inner, ranges, layoutMs, carriesFonts } = laidOut;
  // An unmerged answer is the saved file's layout while the editor holds other
  // blocks, so neither clicks nor the Pages tab's page map may trust it.
  const hits = laidOut.hits && !unmerged;
  // Nor may a problem's place: its path is one into the saved file's blocks.
  const problems = unmerged
    ? laidOut.info.problems.map(({ path: _, ...p }) => p)
    : laidOut.info.problems;
  res.json({
    key,
    ...laidOut.info,
    problems,
    carriesFonts,
    hadLayout,
    replacedImages,
    kinds,
    // Only with hits: it maps the editor's lists and quotes to these pages.
    ...(hits ? { inner } : {}),
    hits,
    ...(hits && ranges ? { starts: ranges.starts, ends: ranges.ends } : {}),
    live: isLive,
    ...(unmerged ? { unmerged: true } : {}),
    // ADR-063 rule 7: editing on the page is offered only under 1 s.
    layoutMs,
    // Rule 7: the engines this server offers editing on pages to, so the
    // window needs no build-time switch (empty while dark).
    editOnPages: offeredEngines(),
  });
}

export function underConflict(id: string): boolean {
  return Boolean(getDocument(id)?.getMap(Y_MAP_DOCUMENT_META).get(Y_MAP_EXTERNAL_CONFLICT));
}

export function makePmdPagesHandler(policy: OwnWindowPolicy | undefined) {
  return async (req: Request, res: Response): Promise<void> => {
    const entry = front(req, res, policy);
    if (!entry) return;
    try {
      const sv = typeof req.query.sv === "string" ? req.query.sv : "";
      const live = req.query.live === "1";
      // The file's own layout, answered for the editor's text (a vector too
      // long to merge with) or under a conflict, is of other blocks than the
      // editor's: no clicks and no page map from it, as `mergeLive` decides.
      let unmerged = (live && sv.length > MAX_SV_CHARS) || underConflict(entry.id);
      if (live && sv.length <= MAX_SV_CHARS) {
        const doc = getDocument(entry.id);
        const covered = doc ? covers(doc, sv) : null;
        if (!doc || covered === null) {
          res.status(400).json({ error: "BAD_REQUEST", message: "A state vector is required." });
          return;
        }
        if (!covered) {
          res.json({ behind: true });
          return;
        }
        const l = await loadLive(entry, doc);
        if (l === "too-large") return tooLarge(res);
        if (l !== "unmerged") return answer(res, l.key, l.laidOut, true);
        unmerged = true;
      }
      const c = await load(entry);
      if (c === "too-large") return tooLarge(res);
      answer(res, c.key, c.laidOut, false, unmerged);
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
      const held = await heldLayout(entry, key);
      if (!held) return stale(res);
      if (n >= held.pages) {
        res.status(404).json({ error: "NOT_FOUND", message: "No such page." });
        return;
      }
      const page = await drawPage(key, n).catch(async (err) => {
        // Pushed out of the worker by another file's layout, or the worker restarted.
        if (!(err instanceof PmdPagesError) || !["gone", "crashed", "time"].includes(err.failure))
          throw err;
        if ((await layOutOnce(held.job, held.again)) !== key) throw new PmdPagesError("gone");
        return drawPage(key, n);
      });
      res.json(page);
    } catch (err) {
      if (err instanceof PmdPagesError && err.failure === "gone") return stale(res);
      failed(res, err);
    }
  };
}
