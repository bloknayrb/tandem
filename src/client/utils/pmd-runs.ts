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
import { API_PMD_RUNS } from "../../shared/api-paths.js";
import {
  type BlockText,
  blockText,
  type NeutralBlock,
  type NeutralPart,
} from "../../shared/pmd/block-digest.js";
import { PMD_EDIT_ON_PAGES, type PmdPagesEngine } from "../../shared/pmd/edit-on-pages.js";
import { API_BASE } from "./fileUpload.js";
import { facesOffered } from "./pmd-faces.js";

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
  align: null;
  runs: RunLine[];
}

export interface RunsReply {
  key: string;
  faces: string[];
  blocks: RunBlock[];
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
 * For each digest, the editor's and the answer's blocks holding it are paired
 * in document order when their counts are equal, and none of them when they
 * differ. Never by index. Pairs whose answer order does not rise with the
 * editor's are then dropped (the longest rising run is kept), so the page
 * order never runs against the editor's.
 */
export function pairRuns(
  editorDigests: readonly (string | null)[],
  answer: readonly RunBlock[],
): Map<number, RunBlock> {
  const ordered = [...answer].sort((a, b) => a.ordinal - b.ordinal);
  const byDigest = new Map<string, { editor: number[]; answer: RunBlock[] }>();
  editorDigests.forEach((d, i) => {
    if (d === null) return;
    const e = byDigest.get(d) ?? { editor: [], answer: [] };
    e.editor.push(i);
    byDigest.set(d, e);
  });
  for (const b of ordered) byDigest.get(b.digest)?.answer.push(b);
  const pairs: [number, RunBlock][] = [];
  for (const { editor, answer: blocks } of byDigest.values()) {
    if (editor.length !== blocks.length) continue;
    editor.forEach((index, k) => pairs.push([index, blocks[k]]));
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
