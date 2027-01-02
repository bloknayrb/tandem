/**
 * A live layout's runs in the window (ADR-063 rule 3; page-editing plan step
 * 1): each top-level paragraph's and heading's digest, read from the editor's
 * own ProseMirror nodes, the pairing of the server's runs with the editor's
 * blocks, and the fetcher. Nothing here draws or applies a run yet (that is
 * the editing surface, plan step 4), and nothing calls the fetcher from a
 * component.
 *
 * Dark behind `PMD_EDIT_ON_PAGES` (rule 7): `loadRuns` refuses unless the
 * window's engine is on, and the server answers 404 until one is.
 */
import { API_PMD_PAGE, API_PMD_RUNS, API_PMD_RUNS_PAGE } from "../../shared/api-paths.js";
import {
  type BlockText,
  blockText,
  type NeutralBlock,
  type NeutralPart,
} from "../../shared/pmd/block-digest.js";
import { PMD_EDIT_ON_PAGES, type PmdPagesEngine } from "../../shared/pmd/edit-on-pages.js";
import { API_BASE } from "./fileUpload.js";
import { facesOffered } from "./pmd-faces.js";
import { type PmdPageHits, readHits } from "./pmd-pages.js";

/** `[blockOffset, length, x, flags]`, as `server/file-io/pmd/block-runs.ts` sends it. */
export type RunWord = [offset: number, length: number, x: number, flags: number];

export interface RunLine {
  page: number;
  baseline: number;
  face: number;
  size: number;
  colour: string;
  features: [string, number][];
  lang: string | null;
  right: null;
  words: RunWord[];
}

export interface RunBlock {
  ordinal: number;
  digest: string;
  /** The editor's blocks with this digest at the merge, and which of them this is (from 0). */
  copies: number;
  copy: number;
  align: null;
  runs: RunLine[];
  /**
   * Its list marker's box on the page, `[page, left, right, top, bottom]` in
   * thousandths of a point (the server's `MarkerBox`; lists-and-quotes plan
   * L2b, option C). Read with care: it is checked where it is used.
   */
  markers?: [number, number, number, number, number][];
}

/**
 * Where a laid-out block is drawn on one page, and the ground it stands on:
 * `[page, left, right, top, bottom, colour, groundLeft, groundRight,
 * groundTop, groundBottom]` in thousandths of a point, `colour` as `rrggbb` or
 * null for the page's paper (the server's `drawn-extents.ts`). Read with care:
 * `drawn-covers.ts` checks every box.
 */
export type DrawnBox = [
  number,
  number,
  number,
  number,
  number,
  string | null,
  number,
  number,
  number,
  number,
];

export interface RunsReply {
  key: string;
  faces: string[];
  blocks: RunBlock[];
  /** Every laid-out block's drawn boxes on the asked pages, by laid-out path key. */
  drawn?: [string, DrawnBox[]][];
  /**
   * Why an empty answer is empty: `words` (past the word cap: the file is
   * too long for the mode), else another reason the server gives.
   */
  cause?: string;
}

/** The parts of a ProseMirror node this module reads. */
export interface PmNodeLike {
  type: { name: string };
  attrs: Record<string, unknown>;
  isText: boolean;
  isLeaf: boolean;
  isInline: boolean;
  text?: string;
  marks: readonly { type: { name: string } }[];
  childCount: number;
  child(index: number): PmNodeLike;
}

/** `node`'s neutral form, or null when its inline content is not text and leaves. */
export function neutralOfNode(node: PmNodeLike): NeutralBlock | null {
  const parts: NeutralPart[] = [];
  for (let i = 0; i < node.childCount; i++) {
    const c = node.child(i);
    if (c.isText) parts.push({ text: c.text ?? "", marks: c.marks.map((m) => m.type.name) });
    else if (c.isInline && c.isLeaf) parts.push({ leaf: c.type.name });
    else return null;
  }
  return { type: node.type.name, attrs: node.attrs, parts };
}

/** Nodes are immutable: a keystroke reads again only the block it changed. */
const textCache = new WeakMap<object, BlockText | null>();

/** A top-level block's text and digest, or null when it carries no runs. */
export function textOfNode(node: PmNodeLike): BlockText | null {
  const hit = textCache.get(node);
  if (hit !== undefined) return hit;
  const neutral = neutralOfNode(node);
  const text = neutral ? blockText(neutral) : null;
  textCache.set(node, text);
  return text;
}

/**
 * Which answer block goes with each editor block, by editor index (rule 3).
 * An answer block names how many of the editor's blocks held its digest at
 * the merge (`copies`) and which one it was (`copy`); it is paired with the
 * editor's `copy`-th block of that digest, in document order, only while
 * the editor holds exactly `copies` of them, so a page range that leaves
 * copies out, or a copy the matcher dropped, never shifts the pairing.
 * Never by index. Pairs whose answer order does not rise with the editor's
 * are then dropped (the longest rising run is kept), so the page order
 * never runs against the editor's.
 */
export function pairRuns(
  editorDigests: readonly (string | null)[],
  answer: readonly RunBlock[],
): Map<number, RunBlock> {
  const byDigest = new Map<string, number[]>();
  editorDigests.forEach((d, i) => {
    if (d === null) return;
    const same = byDigest.get(d);
    if (same) same.push(i);
    else byDigest.set(d, [i]);
  });
  const pairs: [number, RunBlock][] = [];
  const taken = new Set<number>();
  for (const b of answer) {
    const editor = byDigest.get(b.digest);
    if (!editor || editor.length !== b.copies || !Number.isInteger(b.copy)) continue;
    const index = editor[b.copy];
    if (index === undefined || taken.has(index)) continue;
    taken.add(index);
    pairs.push([index, b]);
  }
  pairs.sort((a, b) => a[0] - b[0]);
  return new Map(rising(pairs));
}

/** The longest subsequence of `pairs` (in editor order) whose answer ordinals rise. */
function rising(pairs: [number, RunBlock][]): [number, RunBlock][] {
  const tails: number[] = [];
  const prev = new Array<number>(pairs.length).fill(-1);
  pairs.forEach(([, b], i) => {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pairs[tails[mid]][1].ordinal < b.ordinal) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[i] = tails[lo - 1];
    tails[lo] = i;
  });
  const out: [number, RunBlock][] = [];
  for (let i = tails.length ? tails[tails.length - 1] : -1; i >= 0; i = prev[i]) out.push(pairs[i]);
  return out.reverse();
}

/** Whether this window may ask for runs at all: the same engine test as the faces. */
export function runsOffered(
  flags: Record<PmdPagesEngine, boolean> = PMD_EDIT_ON_PAGES,
  engine?: PmdPagesEngine | null,
): boolean {
  return engine === undefined ? facesOffered(flags) : facesOffered(flags, engine);
}

/**
 * The runs of the live layout `key` for pages `from` to `from + count - 1`,
 * or null: not offered here, the layout is no longer the document's (409),
 * or any other failure. A page answer that was `unmerged` or not `live` has
 * no runs, and its key must not be passed here.
 */
export async function loadRuns(
  documentId: string,
  key: string,
  from: number,
  count: number,
  fetchImpl: typeof fetch = fetch,
  offered = runsOffered(),
): Promise<RunsReply | null> {
  if (!offered) return null;
  const q = new URLSearchParams({ documentId, key, from: String(from), count: String(count) });
  try {
    const res = await fetchImpl(`${API_BASE}${API_PMD_RUNS}?${q}`);
    if (!res.ok) return null;
    const body = (await res.json()) as RunsReply;
    return body.key === key && Array.isArray(body.blocks) ? body : null;
  } catch {
    return null;
  }
}

/** A page drawn without the words of the blocks the window named (`GET /api/pmd/runs/page`). */
export interface StrippedPage {
  svg: string;
  hits: unknown;
  /** The ordinals removed from this page; null when the page is drawn whole. */
  removed: number[] | null;
}

/**
 * One page fetch for the page-editing mode (plan 4.4 §3, "results"): the
 * page, or why not. `stale`: the layout is gone (409, 404). `transient`: a
 * 503, another 5xx or the network. `refused`: anything else, or a body that
 * is not this request's page. `conflict`: the page was answered whole under a
 * merge conflict. `aborted`: the caller's own abort.
 */
export type PageAnswer<T> = { ok: T } | "stale" | "transient" | "refused" | "conflict" | "aborted";

function byStatus(status: number): "stale" | "transient" | "refused" {
  if (status === 409 || status === 404) return "stale";
  return status >= 500 ? "transient" : "refused";
}

function thrown(signal: AbortSignal | undefined): "aborted" | "transient" {
  return signal?.aborted ? "aborted" : "transient";
}

/**
 * Page `n` of the live layout `key` without the words of the blocks
 * `without` names (ascending ordinals). `refused` when runs are not offered,
 * for an empty list, or when the echo is not exactly the list sent. The
 * mode's contract (ADR-063 rule 4): such a page is shown only while each
 * block it named is paired, flowing in the editor, or deleted, so no word is
 * drawn twice; a whole page answered for a list is not exact, and ends
 * editing on the page.
 */
export async function loadStrippedPage(
  documentId: string,
  key: string,
  n: number,
  without: readonly number[],
  fetchImpl: typeof fetch = fetch,
  offered = runsOffered(),
  signal?: AbortSignal,
): Promise<PageAnswer<StrippedPage>> {
  if (!offered || without.length === 0) return "refused";
  const q = new URLSearchParams({ documentId, key, n: String(n), without: without.join(",") });
  try {
    const res = await fetchImpl(`${API_BASE}${API_PMD_RUNS_PAGE}?${q}`, { signal });
    if (!res.ok) return byStatus(res.status);
    const body = (await res.json()) as { conflict?: unknown };
    if (body?.conflict === true) return "conflict";
    const page = readStripped(body, without);
    return page ? { ok: page } : "refused";
  } catch {
    return thrown(signal);
  }
}

/**
 * Page `n` whole (`/api/pmd/page`), as a URL `makeUrl` makes from its SVG:
 * the mode's own fetch, for a page with no paired block. The Pages view
 * keeps `fetchPmdPage`.
 */
export async function fetchModePage(
  documentId: string,
  key: string,
  n: number,
  makeUrl: (svg: string) => string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<PageAnswer<{ url: string; hits: PmdPageHits | null }>> {
  const q = new URLSearchParams({ documentId, key, n: String(n) });
  try {
    const res = await fetchImpl(`${API_BASE}${API_PMD_PAGE}?${q}`, { signal });
    if (!res.ok) return byStatus(res.status);
    const { svg, hits } = (await res.json()) as { svg?: unknown; hits?: unknown };
    if (typeof svg !== "string" || !svg.startsWith("<svg ")) return "refused";
    return { ok: { url: makeUrl(svg), hits: readHits(hits) } };
  } catch {
    return thrown(signal);
  }
}

/** The route's answer, only if it is the page for exactly the list sent. */
function readStripped(data: unknown, without: readonly number[]): StrippedPage | null {
  const body = data as Partial<StrippedPage> & { without?: unknown };
  const echo = body.without;
  const same =
    Array.isArray(echo) && echo.length === without.length && echo.every((o, i) => o === without[i]);
  if (!same || typeof body.svg !== "string" || !body.svg.startsWith("<svg ")) return null;
  const removed = body.removed ?? null;
  if (removed !== null && !partOf(removed, without)) return null;
  const hits = body.hits;
  if (hits !== undefined && (typeof hits !== "object" || hits === null)) return null;
  return { svg: body.svg, hits, removed };
}

/**
 * Whether `removed` is strictly ascending and a part of `without` (itself
 * ascending): what the server promises, so anything else is not this
 * request's page. One pass over both.
 */
function partOf(removed: unknown, without: readonly number[]): boolean {
  if (!Array.isArray(removed)) return false;
  let j = 0;
  for (const o of removed) {
    while (j < without.length && without[j] < o) j++;
    if (j === without.length || without[j] !== o) return false;
    j++;
  }
  return true;
}
