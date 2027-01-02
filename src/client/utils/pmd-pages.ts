import * as Y from "yjs";
import { API_PMD_PAGE, API_PMD_PAGES } from "../../shared/api-paths.js";
import { topBlockMap } from "../../shared/pmd/block-map.js";
import { PMD_EDIT_ON_PAGES, type PmdPagesEngine } from "../../shared/pmd/edit-on-pages.js";
import { API_BASE } from "./fileUpload.js";

/**
 * The Pages view's reads (pmd-render page-layout plan): an open `.pmd` laid
 * out into real pages by the server, from the file merged with the unsaved
 * edits (or, when they cannot be merged, the file as last saved), and where a
 * click on a page lands in the editor.
 */

export interface PmdPagesProblem {
  line: number;
  code: string;
  message: string;
  warning: boolean;
  /** The block it is in (`pathPosition`), when it is in the text and the blocks may be trusted. */
  path?: number[];
}

export interface PmdPages {
  key: string;
  pages: number;
  /** Page size in points (1/72 inch). */
  width: number;
  height: number;
  labels: string[];
  problems: PmdPagesProblem[];
  /** The file has a font of its own, so "no font" means one style is missing. */
  carriesFonts: boolean;
  /** Images left out of the pages (an SVG, or one that failed Tandem's checks). */
  replacedImages: number;
  /** Laid out with the unsaved edits merged in. */
  live: boolean;
  /** The edits could not be merged (a save would refuse), so these are the saved file's pages. */
  unmerged: boolean;
  /** Clicks can find their block, while the editor's top-level blocks match `kinds`. */
  hits: boolean;
  kinds: string[];
  /**
   * Each list, item and quote's child kinds by its layout path key ("3.0"):
   * how the editor's leaves inside them map to the pages (`leaf-walk.ts`).
   * Absent or empty without hits, or past the server's cap: nothing nested maps.
   */
  inner?: ReadonlyMap<string, readonly string[]>;
  /** Each page's first and last block path (null: none), when `hits` is on. */
  ranges?: { starts: (number[] | null)[]; ends: (number[] | null)[] };
  /** The engines the server offers editing on pages to (ADR-063 rule 7); empty while dark. */
  editOnPages: PmdPagesEngine[];
  /** How long the layout took, in ms (ADR-063 rule 7: editing is offered under 1 s); null if not sent. */
  layoutMs: number | null;
}

/** One page's click targets: `[baseline, firstX, lastX, path index]` in 1/1000 pt. */
export interface PmdPageHits {
  rows: [number, number, number, number][];
  paths: number[][];
}

/** Why the pages are not shown: the file's own failure, its size, or the server. */
export type PmdPagesRefusal = "cannot-lay-out" | "too-large" | "too-complex" | "unavailable";

const KEY = /^[0-9a-f]{64}:[0-9a-f]{16}$/;

function isProblem(p: unknown): p is PmdPagesProblem {
  const x = p as Partial<PmdPagesProblem> | null;
  return (
    typeof x === "object" &&
    x !== null &&
    Number.isInteger(x.line) &&
    typeof x.code === "string" &&
    typeof x.message === "string" &&
    typeof x.warning === "boolean"
  );
}

function readProblem({ line, code, message, warning, path }: PmdPagesProblem): PmdPagesProblem {
  return { line, code, message, warning, ...(isPath(path) ? { path } : {}) };
}

/** Read the server's answer, keeping only what has the expected shape. */
export function readPages(data: unknown): PmdPages | null {
  const d = data as Partial<PmdPages> | null;
  if (typeof d !== "object" || d === null) return null;
  if (typeof d.key !== "string" || !KEY.test(d.key)) return null;
  const pages = d.pages;
  if (!Number.isInteger(pages) || (pages as number) < 0) return null;
  const size = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n > 0;
  if ((pages as number) > 0 && (!size(d.width) || !size(d.height))) return null;
  const labels = Array.isArray(d.labels) ? d.labels.map((l) => String(l)) : [];
  return {
    key: d.key,
    pages: pages as number,
    width: size(d.width) ? (d.width as number) : 0,
    height: size(d.height) ? (d.height as number) : 0,
    labels,
    problems: Array.isArray(d.problems) ? d.problems.filter(isProblem).map(readProblem) : [],
    carriesFonts: d.carriesFonts === true,
    replacedImages: Number.isInteger(d.replacedImages) ? (d.replacedImages as number) : 0,
    layoutMs: readLayoutMs(d.layoutMs),
    ...readLive(d),
  };
}

/** `inner` from the answer: well-formed entries only (a malformed one maps nothing nested). */
function readInner(v: unknown): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (!Array.isArray(v)) return out;
  for (const e of v) {
    if (!Array.isArray(e) || typeof e[0] !== "string" || !Array.isArray(e[1])) continue;
    out.set(
      e[0],
      e[1].map((k: unknown) => String(k)),
    );
  }
  return out;
}

/** `inner`, set only when the answer maps something nested (as the server sends it). */
function innerOf(hits: boolean, v: unknown): Pick<PmdPages, "inner"> {
  const inner = hits ? readInner(v) : null;
  return inner?.size ? { inner } : {};
}

/** How long the layout took, ms; null when missing or not a duration. */
function readLayoutMs(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

function readLive(
  d: Partial<PmdPages> & { starts?: unknown; ends?: unknown },
): Pick<PmdPages, "live" | "unmerged" | "hits" | "kinds" | "inner" | "ranges" | "editOnPages"> {
  const hits = d.hits === true;
  const pages = d.pages as number;
  const starts = hits ? readPaths(d.starts, pages) : null;
  const ends = hits ? readPaths(d.ends, pages) : null;
  return {
    live: d.live === true,
    unmerged: d.unmerged === true,
    hits,
    kinds: Array.isArray(d.kinds) ? d.kinds.map((k) => String(k)) : [],
    ...innerOf(hits, (d as { inner?: unknown }).inner),
    ...(starts && ends ? { ranges: { starts, ends } } : {}),
    // A string first: `Object.hasOwn` turns ["msedge"] into the key "msedge".
    editOnPages: Array.isArray(d.editOnPages)
      ? [
          ...new Set(
            d.editOnPages.filter(
              (e): e is PmdPagesEngine =>
                typeof e === "string" && Object.hasOwn(PMD_EDIT_ON_PAGES, e),
            ),
          ),
        ]
      : [],
  };
}

/** Deepest path the server sends (`MAX_DEPTH` in the block parser). */
const MAX_PATH = 32;

/** One path or null per page, or null when the list has another shape. */
function readPaths(v: unknown, pages: number): (number[] | null)[] | null {
  if (!Array.isArray(v) || v.length !== pages) return null;
  const ok = v.every((p) => p === null || isPath(p));
  return ok ? (v as (number[] | null)[]) : null;
}

function isPath(p: unknown): p is number[] {
  return Array.isArray(p) && p.length > 0 && p.length <= MAX_PATH && p.every(isIndex);
}

const isIndex = (n: unknown) => Number.isInteger(n) && (n as number) >= 0;

/** A page's click targets, or null when they do not have the expected shape. */
export function readHits(data: unknown): PmdPageHits | null {
  const d = data as Partial<PmdPageHits> | null;
  if (typeof d !== "object" || d === null || !Array.isArray(d.rows) || !Array.isArray(d.paths))
    return null;
  const paths = d.paths;
  if (!paths.every((p) => Array.isArray(p) && p.length > 0 && p.every(isIndex))) return null;
  const rows = d.rows;
  const ok = rows.every(
    (r) =>
      Array.isArray(r) &&
      r.length === 4 &&
      r.slice(0, 3).every((n) => Number.isInteger(n)) &&
      (r[3] === -1 || (isIndex(r[3]) && r[3] < paths.length)),
  );
  return ok ? { rows: rows as PmdPageHits["rows"], paths: paths as number[][] } : null;
}

async function refusal(res: Response): Promise<PmdPagesRefusal> {
  if (res.status === 413) return "too-large";
  if (res.status !== 422) return "unavailable";
  // The file's own refusal: one that ran out of time was too big, not broken.
  try {
    const body = (await res.json()) as { reason?: unknown } | null;
    return body?.reason === "time" ? "too-complex" : "cannot-lay-out";
  } catch {
    return "cannot-lay-out";
  }
}

/** The editor's state vector, as the live request sends it (base64url). */
export function stateVectorParam(sv: Uint8Array): string {
  let bin = "";
  for (const b of sv) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** How often a one-off request is asked again while the server lacks the latest edits. */
export const BEHIND_TRIES = 10;
const BEHIND_WAIT_MS = 250;
export const STILL_BEHIND =
  "Your latest edits hadn't reached Tandem's server yet. Try again in a moment.";

/** `ask`'s first answer from a server that has every edit in `ydoc`, or "behind" after a few tries. */
export async function untilCaughtUp<T>(
  ydoc: Y.Doc,
  ask: (sv: string) => Promise<T | "behind">,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<T | "behind"> {
  for (let i = 0; i < BEHIND_TRIES; i++) {
    const answer = await ask(stateVectorParam(Y.encodeStateVector(ydoc)));
    if (answer !== "behind") return answer;
    await wait(BEHIND_WAIT_MS);
  }
  return "behind";
}

/**
 * The document's pages: with `sv` (the editor's state vector), laid out with
 * the unsaved edits, or `behind` while the server has not yet received all of
 * the editor's changes (ask again shortly).
 */
export async function fetchPmdPages(
  documentId: string,
  sv?: Uint8Array,
): Promise<
  | { ok: true; pages: PmdPages }
  | { ok: true; behind: true }
  | { ok: false; refusal: PmdPagesRefusal }
> {
  try {
    const live = sv ? `&live=1&sv=${stateVectorParam(sv)}` : "";
    const res = await fetch(
      `${API_BASE}${API_PMD_PAGES}?documentId=${encodeURIComponent(documentId)}${live}`,
    );
    if (!res.ok) return { ok: false, refusal: await refusal(res) };
    const data = (await res.json()) as { behind?: unknown };
    if (data?.behind === true) return { ok: true, behind: true };
    const pages = readPages(data);
    return pages ? { ok: true, pages } : { ok: false, refusal: "unavailable" };
  } catch {
    return { ok: false, refusal: "unavailable" };
  }
}

/**
 * One page as an SVG blob URL for an `<img>` (which runs no script and loads
 * nothing) with its click targets, or "stale" when the document no longer
 * holds the layout `key` names. The caller revokes the URL.
 */
export async function fetchPmdPage(
  documentId: string,
  key: string,
  n: number,
): Promise<{ url: string; hits: PmdPageHits | null } | "stale" | null> {
  try {
    const q = `documentId=${encodeURIComponent(documentId)}&key=${encodeURIComponent(key)}&n=${n}`;
    const res = await fetch(`${API_BASE}${API_PMD_PAGE}?${q}`);
    if (res.status === 409) return "stale";
    if (!res.ok) return null;
    const { svg, hits } = (await res.json()) as { svg?: unknown; hits?: unknown };
    if (typeof svg !== "string" || !svg.startsWith("<svg ")) return null;
    const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
    return { url, hits: readHits(hits) };
  } catch {
    return null;
  }
}

/**
 * What the banner over the pages says, in order; empty when there is nothing
 * to say. What left a file with no pages is said by `pagesProblem`
 * (`pmd-pages-problem.ts`), not here.
 */
export function pagesNotices(p: PmdPages): string[] {
  const notes: string[] = [];
  const errors = p.problems.filter((x) => !x.warning).length;
  if (p.pages === 0) return errors === 0 ? ["This file has no pages to show."] : [];
  if (p.replacedImages > 0) {
    notes.push(
      p.replacedImages === 1
        ? "One image is shown as a grey box: Tandem shows only PNG and JPEG images it has checked."
        : `${p.replacedImages} images are shown as grey boxes: Tandem shows only PNG and JPEG images it has checked.`,
    );
  }
  if (errors > 0) {
    notes.push(
      errors === 1
        ? "The layout found one problem in this file, so some of it may not look as its author meant."
        : `The layout found ${errors} problems in this file, so some of it may not look as its author meant.`,
    );
  }
  return notes;
}

/** Rough height of a line's text above its baseline, in 1/1000 pt (a 12 pt face). */
const ABOVE_BASELINE = 9_000;
/** How far right of a run's last word's left edge still counts as on the run. */
export const PAST_LAST_WORD = 60_000;

/**
 * The path of the block under a click at `(x, y)` (1/1000 pt from the page's
 * top left), or null. The nearest line wins, and among runs on that line the
 * one whose words span the click, else the nearest.
 */
export function blockAt(hits: PmdPageHits, x: number, y: number): number[] | null {
  let best: { score: number; path: number } | null = null;
  for (const [baseline, firstX, lastX, path] of hits.rows) {
    if (path < 0) continue;
    const dy = Math.abs(y - (baseline - ABOVE_BASELINE / 2));
    const dx =
      x < firstX ? firstX - x : x > lastX + PAST_LAST_WORD ? x - lastX - PAST_LAST_WORD : 0;
    const score = dy * 4 + dx;
    if (!best || score < best.score) best = { score, path };
  }
  return best ? hits.paths[best.path] : null;
}

/** The structural shape `blockAt`'s paths are read against: a ProseMirror node, or enough of one. */
export interface BlockTree {
  childCount: number;
  child(index: number): BlockTree & { nodeSize: number; type: { name: string } };
}

/**
 * Each laid-out top-level block's index in the editor, or null when the
 * editor's blocks are no longer the ones the pages were laid out from
 * (`topBlockMap`, shared with the pages worker's run matcher).
 */
export function blockMap(doc: BlockTree, kinds: readonly string[]): number[] | null {
  const top = Array.from({ length: doc.childCount }, (_, i) => {
    const node = doc.child(i);
    return { type: node.type.name, empty: node.childCount === 0 };
  });
  return topBlockMap(top, kinds);
}

/**
 * The position just inside the block `path` names (as deep as the editor's
 * tree allows). `map` turns its first, top-level index into the editor's
 * (see `blockMap`).
 */
export function pathPosition(
  doc: BlockTree,
  path: readonly number[],
  map?: readonly number[],
): number {
  let node: BlockTree = doc;
  let pos = 0;
  for (let depth = 0; depth < path.length; depth++) {
    const index = depth === 0 && map ? (map[path[0]] ?? node.childCount) : path[depth];
    if (index >= node.childCount) break;
    let at = pos;
    for (let i = 0; i < index; i++) at += node.child(i).nodeSize;
    node = node.child(index);
    pos = at + 1;
  }
  return pos;
}

export const REFUSAL_TEXT: Record<PmdPagesRefusal, string> = {
  "cannot-lay-out": "This file couldn't be laid out into pages.",
  "too-large": "This file is too large to lay out into pages.",
  "too-complex": "This file is too large or complex to lay out into pages.",
  unavailable: "Pages aren't available right now. Try again in a moment.",
};
