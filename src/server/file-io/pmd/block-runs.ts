/**
 * Where each word of a layout sits, matched to the editor's own text of its
 * block (ADR-063 rules 1, 3 and 8; page-editing plan step 1). Pure: the pages
 * worker runs it beside the layout, for top-level paragraphs and headings
 * only (rule 11).
 *
 * The record names a run's block by its source line; `bodyPaths` turns that
 * into a laid-out top-level block, and `topBlockMap` into the editor's block,
 * whose text (`BlockText`) came from the same Y.Doc state the layout was
 * merged from. The words are then walked through that text, strictly: each
 * starts where the last ended, past separators only (white space, and a hard
 * break), and the text must be used up apart from separators and a trailing
 * raw-source run (a heading's `{#id}`). The walk is the check that the block
 * is the one laid out: a word not found where the walk expects it, text the
 * layout made up (a page reference), an inline image, a heading of another
 * depth, or runs that do not move forward in (page, baseline) and rightward
 * on a line, all drop the block, which then flows the browser's way. Nothing
 * is guessed and nothing is adjusted.
 *
 * Offsets are `blockOffset`s into `BlockText.text` (an inline leaf counting
 * one), never annotation offsets.
 */

import { type BlockText, headingIdTail, LEAF_CHAR } from "../../../shared/pmd/block-digest.js";
import { type TopBlock, topBlockMap } from "../../../shared/pmd/block-map.js";
import {
  CONTAINERS,
  copiesOf,
  editorPath,
  type LeafAccess,
  leavesOf,
  pathKey,
  unitDigest,
} from "../../../shared/pmd/leaf-walk.js";
import { type DrawnBox, drawnExtents } from "./drawn-extents.js";
import { type BodyPaths, pathAt } from "./layout-hits.js";
import { blockedOwners, DOC_STRIP_BUDGET, StripBudget, type StripPage } from "./page-strip.js";
import { pushAll } from "./push-all.js";
import {
  type RecordMark,
  type RecordPage,
  type RecordRun,
  type RecordRuns,
  readRuns,
} from "./record-runs.js";

/** Most words kept for one layout; past it a layout carries no runs (151 pages hold about 60,000). */
export const MAX_RUN_WORDS = 250_000;

/** A word's flag: the line breaks after it at a soft hyphen, drawn as `-`. */
export const WORD_HYPHEN = 1;

/** `[blockOffset, length, x, flags]`: `length` in the block's text, soft hyphens included. */
export type RunWord = [offset: number, length: number, x: number, flags: number];

export interface BlockRun {
  page: number;
  /** Thousandths of a point from the page's top, as the record. */
  baseline: number;
  face: number;
  size: number;
  colour: string;
  features: [string, number][];
  lang: string | null;
  /** Reserved for the right edge of the run's line; null until the record gives one. */
  right: null;
  words: RunWord[];
}

export interface RunBlock {
  /** The block's order in the layout (not an editor index: pairing is by digest). */
  ordinal: number;
  digest: string;
  /**
   * How many of the editor's leaves (`leaf-walk.ts`: top-level blocks, and
   * blocks in lists and quotes) held this digest when the layout was merged,
   * and which of them (from 0, in document order) this is: the window pairs its k-th block of a digest with `copy` k, and only
   * while it holds exactly `copies` of them (rule 3), whatever page range or
   * dropped block an answer leaves out.
   */
  copies: number;
  copy: number;
  /** Reserved: the record does not state alignment, so justified gaps stay unclassified. */
  align: null;
  runs: BlockRun[];
  /**
   * The list markers drawn for this leaf (its bullet or number, or a task
   * item's checkbox drawn as rects: `drawnMarker`), each
   * `[page, left, right, top, bottom]` in thousandths of a point: a marker
   * run is the record's next leaf's (lists-and-quotes plan L2b, option C, so
   * the window can hide the markers of items a new one moved). Absent: none.
   */
  markers?: MarkerBox[];
}

export type MarkerBox = [page: number, left: number, right: number, top: number, bottom: number];

/** Each run's place among its page's record words, kept in the worker for step 2's glyph removal. */
export interface KeptRunBlock extends RunBlock {
  /** Per run, the page-wide ordinal of its first word. */
  firstWord: number[];
}

/** The editor's top-level blocks, as the live merge read them. */
export interface EditorBlocks {
  top: TopBlock[];
  /** By top-level index: the block's text, or null when it carries no runs. */
  texts: (BlockText | null)[];
  /**
   * The same blocks as a tree, lists, items and quotes with their children
   * (lists-and-quotes plan, L1). Absent, the top level alone is walked.
   */
  nodes?: EditorNode[];
}

/** An editor block as the run matcher reads it: a leaf's text, a container's children. */
export interface EditorNode extends TopBlock {
  text: BlockText | null;
  kids?: EditorNode[];
}

/** How `leaf-walk.ts` reads an `EditorNode`. */
export const EDITOR_NODES: LeafAccess<EditorNode> = {
  type: (n) => n.type,
  children: (n) => n.kids ?? [],
  empty: (n) => n.empty,
};

export interface LayoutRuns {
  /** The record's face asset ids, by face index. */
  faces: string[];
  blocks: KeptRunBlock[];
  /**
   * What a page drawn without some blocks' words checks each removal against:
   * each run's place, size, colour and word starts, and the page's marks, the
   * worker's own and never sent. No word text is kept.
   */
  pages: StripPage[];
  /**
   * Where every laid-out block is drawn, by laid-out path key, the blocks the
   * window never pairs included (`drawn-extents.ts`): for the window to paper
   * over a block shown only as a picture until the next layout.
   */
  drawn: [string, DrawnBox[]][];
}

function leanPage(p: RecordPage): StripPage {
  return {
    marks: p.marks,
    runs: p.runs.map((r) => ({
      ...(r.block === -1 ? { marker: true as const } : {}),
      baseline: r.baseline,
      size: r.size,
      colour: r.colour,
      words: r.words.map((w) => ({ x: w.x })),
    })),
  };
}

interface Grouped {
  ordinal: number;
  /** The laid-out block's path (`BodyPaths.paths`). */
  path: number[];
  runs: { page: number; run: RecordRun; first: number }[];
  /** The marker runs drawn just before its runs (a bullet, a number). */
  markers: { page: number; run: RecordRun }[];
  /** A task item's checkbox: drawn as rects, not a marker run (see `drawnMarker`). */
  drawn?: MarkerBox;
}

/**
 * Why a layout's runs are none: past the word cap (`words`, the window says the
 * file is too long to edit on the page), or anything else (`refused`).
 */
export type RunsCause = "words" | "refused";

/**
 * The runs of `record` for the editor's blocks, or null when none can be given;
 * `why.cause` then says why (and is removed when runs are given).
 */
export function runsOf(
  record: string,
  paths: BodyPaths,
  editor: EditorBlocks,
  maxWords = MAX_RUN_WORDS,
  why: { cause?: RunsCause } = {},
): LayoutRuns | null {
  why.cause = "refused";
  const map = topBlockMap(editor.top, paths.kinds);
  if (!map) return null;
  let read: RecordRuns;
  try {
    read = readRuns(record);
  } catch {
    return null; // fail closed: every page of this layout stays a picture
  }
  const grouped = groupByBlock(read, paths, maxWords);
  if (!grouped) {
    why.cause = "words";
    return null;
  }
  const leaves = editorLeaves(editor);
  const copies = copiesOf(leaves.digests);
  const nested = new Map(paths.inner.map(([k, kinds]) => [k, kinds]));
  const depths = new Map(paths.inner.map(([k, , levels]) => [k, levels]));
  const memo = new Map<string, number[] | null>();
  const blocks: KeptRunBlock[] = [];
  for (const g of grouped.values()) {
    const at = editorPath(g.path, leaves.top, map, nested, EDITOR_NODES, memo);
    const index = at ? leaves.byPath.get(pathKey(at.path)) : undefined;
    if (index === undefined) continue;
    const text = leaves.texts[index];
    const digest = leaves.digests[index];
    if (!text || digest === null) continue;
    const depth = levelAt(g.path, paths, depths);
    if ((text.type === "heading") !== depth > 0 || text.level !== depth) continue;
    const same = copies.get(digest)!;
    const block = matchBlock(g, text, digest, same.length, same.indexOf(index));
    if (block) blocks.push(block);
  }
  delete why.cause;
  const pages = read.pages.map(leanPage);
  const blocked = blockedBlocks(blocks, pages);
  return {
    faces: read.faces,
    blocks: blocks.filter((b) => !blocked.has(b.ordinal)).sort((a, b) => a.ordinal - b.ordinal),
    pages,
    drawn: drawnOrNone(read, paths),
  };
}

/**
 * The drawn boxes, or none if working them out fails: they only paper over a
 * drawing until the next layout, and a fault there must not cost the runs
 * that page editing needs (as-built review, finding 8).
 */
function drawnOrNone(read: RecordRuns, paths: BodyPaths): [string, DrawnBox[]][] {
  try {
    return drawnExtents(read, paths);
  } catch (e) {
    console.error("[pmd] drawn boxes not worked out:", e instanceof Error ? e.name : "");
    return [];
  }
}

/** The heading depth of the laid-out block at `path` (0: not a heading). */
function levelAt(
  path: readonly number[],
  paths: BodyPaths,
  depths: ReadonlyMap<string, readonly number[]>,
): number {
  if (path.length === 1) return paths.levels[path[0]] ?? -1;
  return depths.get(pathKey(path.slice(0, -1)))?.[path[path.length - 1]] ?? -1;
}

/** The editor's leaves (`leaf-walk.ts`): each one's text, unit digest and place. */
function editorLeaves(editor: EditorBlocks) {
  const top: EditorNode[] =
    editor.nodes ?? editor.top.map((t, i) => ({ ...t, text: editor.texts[i] ?? null }));
  const all = leavesOf(top, EDITOR_NODES);
  const texts = all.map((l) => (l.capped ? null : l.node.text));
  return {
    top,
    texts,
    digests: all.map((l, i) => {
      const t = texts[i];
      return t ? unitDigest(t.digest, l.context) : null;
    }),
    byPath: new Map(all.map((l, i) => [pathKey(l.path), i])),
  };
}

/**
 * The blocks a page could not be drawn without (`blockedOwners`), on any of
 * their pages: their runs are withheld from every page, so the window leaves
 * them to the drawing instead of ending the mode when the page is asked for.
 */
function blockedBlocks(blocks: readonly KeptRunBlock[], pages: readonly StripPage[]): Set<number> {
  const left = pages.map(() => new Map<number, number>());
  for (const b of blocks)
    b.runs.forEach((r, i) => {
      left[r.page]?.set(b.firstWord[i], b.ordinal);
    });
  const out = new Set<number>();
  const doc = new StripBudget(DOC_STRIP_BUDGET);
  pages.forEach((p, n) => {
    for (const o of blockedOwners(p, left[n], doc)) out.add(o);
  });
  return out;
}

/**
 * Every run of a leaf block, by its laid-out path; null past the word cap. A
 * leaf is a paragraph or heading at the top level or inside lists, items and
 * quotes only (lists-and-quotes plan, L1). A run named by a line that starts
 * no block (a table row, a contents entry) drops every leaf of its top-level
 * block, as does one named by a container's own start or a block nested in
 * anything else (Rev 2 S4): nothing there is judged one leaf at a time.
 */
function groupByBlock(
  read: RecordRuns,
  paths: BodyPaths,
  maxWords: number,
): Map<string, Grouped> | null {
  const out = new Map<string, Grouped>();
  const skipped = new Set<number>();
  const nested = new Map(paths.inner.map(([k, kinds]) => [k, kinds]));
  let words = 0;
  read.pages.forEach((p, page) => {
    let first = 0;
    // Marker runs waiting for the leaf run after them, which they are drawn for.
    let markers: { page: number; run: RecordRun }[] = [];
    for (const run of p.runs) {
      const at = first;
      first += run.words.length;
      words += run.words.length;
      if (run.block === -1 && run.words.length > 0) markers.push({ page, run });
      if (run.block <= 0) continue; // a running head, a marker, generated furniture
      const mine = markers;
      markers = [];
      const k = pathAt(paths, run.block);
      if (k < 0) continue;
      const path = paths.paths[k];
      // A block nested in a list or quote that is neither text nor a
      // container (a code block, a table) drops only itself, on any of its
      // lines, as at the top level (PR 3027 review 5, finding 1).
      if (nestedOther(path, nested)) continue;
      if (paths.starts[k] !== run.block || !isLeafPath(path, nested)) {
        skipped.add(path[0]);
        continue;
      }
      const key = pathKey(path);
      const g = out.get(key) ?? { ordinal: out.size, path, runs: [], markers: [] };
      g.runs.push({ page, run, first: at });
      pushAll(g.markers, mine);
      out.set(key, g);
    }
  });
  if (words > maxWords) return null;
  for (const [key, g] of out) if (skipped.has(g.path[0])) out.delete(key);
  placeMarkers(out, read, nested);
  return out;
}

/** Each item's drawn marker box, and none on a shaded ground. */
function placeMarkers(
  out: Map<string, Grouped>,
  read: RecordRuns,
  nested: ReadonlyMap<string, readonly string[]>,
): void {
  for (const g of out.values()) {
    // Only with no marker run: the engine draws an ordered task item
    // (`1. [x]`) with its checkbox alone, no number (measured 2027-01-01).
    if (g.markers.length > 0 || !itemFirst(g.path, nested)) continue;
    const box = drawnMarker(g, marksOf(read, g.runs[0]?.page));
    if (box) g.drawn = box;
  }
  // A marker on a shaded ground is left as drawn: its cover is plain paper,
  // which would cut a hole in the shading (PR 3027 review 6, finding 6).
  for (const g of out.values()) {
    if (shaded(g, marksOf(read, g.markers[0]?.page ?? g.runs[0]?.page))) {
      g.markers = [];
      g.drawn = undefined;
    }
  }
}

function marksOf(read: RecordRuns, page: number | undefined): RecordMark[] | null {
  return page === undefined ? null : (read.pages[page]?.marks ?? null);
}

/**
 * Whether the item's marker (its marker run, else its drawn box) lies inside
 * a larger rect of the page: a box fence's or a table cell's shading.
 */
function shaded(g: Grouped, marks: RecordMark[] | null): boolean {
  const box = markerExtent(g);
  if (!marks || !box) return false;
  const [x0, x1, y0, y1] = box;
  const area = 4 * Math.max(1, (x1 - x0) * (y1 - y0));
  return marks.some(
    (m) =>
      m.kind === "rect" &&
      !m.comment &&
      m.x <= x0 &&
      m.x + m.w >= x1 &&
      m.y <= y0 &&
      m.y + m.h >= y1 &&
      m.w * m.h > area,
  );
}

/** The item's marker as `[left, right, top, bottom]`: its run's first glyph, else its drawn box. */
function markerExtent(g: Grouped): [number, number, number, number] | null {
  const run = g.markers[0]?.run;
  const x = run?.words[0]?.x;
  if (run && x !== undefined) return [x, x + run.size, run.baseline - run.size, run.baseline];
  return g.drawn ? [g.drawn[1], g.drawn[2], g.drawn[3], g.drawn[4]] : null;
}

/**
 * A list item's marker drawn as rects (a task item's checkbox, which has no
 * marker run): the rects wholly left of the item's first word, within three
 * sizes of it, and within its first line's height (a size and a half above
 * its baseline to a third below). Their union, or null when there are none.
 */
function drawnMarker(g: Grouped, marks: RecordMark[] | null): MarkerBox | null {
  const first = g.runs[0];
  const x = first?.run.words[0]?.x;
  if (!first || x === undefined || !marks) return null;
  const { baseline, size } = first.run;
  const top = baseline - Math.ceil(size * 1.5);
  const bottom = baseline + Math.ceil(size / 3);
  let box: MarkerBox | null = null;
  for (const m of marks) {
    if (m.kind !== "rect" || m.comment) continue;
    if (m.x + m.w > x || m.x < x - 3 * size || m.y < top || m.y + m.h > bottom) continue;
    box = box
      ? [
          first.page,
          Math.min(box[1], m.x),
          Math.max(box[2], m.x + m.w),
          Math.min(box[3], m.y),
          Math.max(box[4], m.y + m.h),
        ]
      : [first.page, m.x, m.x + m.w, m.y, m.y + m.h];
  }
  return box;
}

/**
 * Whether the leaf at `path` is a list item's first child: the only leaf a
 * checkbox is drawn for. Not a quote's paragraph, whose rule bar would be
 * taken for a marker, nor an item's second paragraph (PR 3027 review 2,
 * finding 3).
 */
function itemFirst(path: readonly number[], nested: ReadonlyMap<string, readonly string[]>) {
  if (path.length < 2 || path[path.length - 1] !== 0) return false;
  const kinds = nested.get(pathKey(path.slice(0, -2)));
  return kinds?.[path[path.length - 2]] === "listItem";
}

/** Leaf kinds the matcher can hold text for. */
const TEXT_KINDS = new Set(["paragraph", "heading"]);

/** A nested block that is neither a leaf's text kind nor a container. */
function nestedOther(path: readonly number[], nested: ReadonlyMap<string, readonly string[]>) {
  if (path.length === 1) return false;
  const kind = nested.get(pathKey(path.slice(0, -1)))?.[path[path.length - 1]];
  return kind !== undefined && !TEXT_KINDS.has(kind) && !CONTAINERS.has(kind);
}

/**
 * Whether the laid-out block at `path` is a paragraph or heading whose every
 * ancestor is a list, item or quote (a top-level block always passes here;
 * its kind is checked against the editor's).
 */
function isLeafPath(path: readonly number[], nested: ReadonlyMap<string, readonly string[]>) {
  if (path.length === 1) return true;
  const kinds = nested.get(pathKey(path.slice(0, -1)));
  const kind = kinds?.[path[path.length - 1]];
  return kind !== undefined && TEXT_KINDS.has(kind);
}

/** Whether `b` comes after `a` in reading order, as rule 8 requires. */
function forward(a: { page: number; run: RecordRun }, b: { page: number; run: RecordRun }) {
  if (b.page !== a.page) return b.page > a.page;
  if (b.run.baseline !== a.run.baseline) return b.run.baseline > a.run.baseline;
  // The same line: the next run starts right of the last word of this one.
  const last = a.run.words[a.run.words.length - 1];
  return b.run.words[0].x > last.x;
}

function matchBlock(
  g: Grouped,
  text: BlockText,
  digest: string,
  copies: number,
  copy: number,
): KeptRunBlock | null {
  const walk = new Walk(text);
  const runs: BlockRun[] = [];
  for (let i = 0; i < g.runs.length; i++) {
    const { page, run } = g.runs[i];
    if (i > 0 && !forward(g.runs[i - 1], g.runs[i])) return null;
    const words: RunWord[] = [];
    for (let w = 0; w < run.words.length; w++) {
      const word = run.words[w];
      if (w > 0 && word.x <= run.words[w - 1].x) return null;
      const found = walk.word(word.text);
      if (!found) return null;
      words.push([found.offset, found.length, word.x, found.flags]);
    }
    const { baseline, face, size, colour, features, lang } = run;
    runs.push({ page, baseline, face, size, colour, features, lang, right: null, words });
  }
  if (!walk.done()) return null;
  const markers = g.markers.map((m) => markerBox(m, g));
  if (g.drawn) markers.push(g.drawn);
  return {
    ordinal: g.ordinal,
    digest,
    copies,
    copy,
    align: null,
    runs,
    ...(markers.length > 0 ? { markers } : {}),
    firstWord: g.runs.map((r) => r.first),
  };
}

/**
 * A marker's box: from its first word to where its leaf's text starts on the
 * same line (or one em on), a size above its baseline to a third below.
 */
function markerBox(m: { page: number; run: RecordRun }, g: Grouped): MarkerBox {
  const { page, run } = m;
  const left = run.words[0].x;
  const text = g.runs.find((r) => r.page === page && r.run.baseline === run.baseline);
  const start = text?.run.words[0]?.x;
  const right = start !== undefined && start > left ? start : left + run.size;
  return [page, left, right, run.baseline - run.size, run.baseline + Math.ceil(run.size / 3)];
}

const SOFT_HYPHEN = "\u00ad";
const SEPARATOR = /\s/;

/** A strict walk of a block's text, word by word. */
class Walk {
  private pos = 0;
  /** Offsets of hard-break leaves, which separate words like white space. */
  private readonly breaks = new Set<number>();
  /** Where a trailing raw-source run starts (a heading's `{#id}`), or the text's length. */
  private readonly end: number;

  constructor(private readonly block: BlockText) {
    for (const p of block.parts) if (p.leaf === "hardBreak") this.breaks.add(p.from);
    this.end = headingIdTail(block);
  }

  private separator(at: number): boolean {
    const c = this.block.text[at];
    return c === LEAF_CHAR ? this.breaks.has(at) : SEPARATOR.test(c);
  }

  /** The word's place, starting past any separators at the walk's place, or null. */
  word(word: string): { offset: number; length: number; flags: number } | null {
    const t = this.block.text;
    while (this.pos < this.end && this.separator(this.pos)) this.pos++;
    const start = this.pos;
    let at = start;
    let flags = 0;
    for (let k = 0; k < word.length && at !== -1; k++) {
      const c = word[k];
      if (c === SOFT_HYPHEN) {
        if (t[at] === SOFT_HYPHEN) at++;
        continue;
      }
      const breaksHere = c === "-" && k === word.length - 1;
      // An unbroken word's soft hyphens: in the text, not drawn.
      if (!breaksHere) at = this.pastSoftHyphens(at);
      const next = this.step(c, at, breaksHere);
      if (next.hyphen) flags |= WORD_HYPHEN;
      at = next.at;
    }
    if (at === -1 || at === start) return null;
    // A soft hyphen after the word's last letter is the word's, never drawn.
    this.pos = this.pastSoftHyphens(at);
    at = this.pos;
    return { offset: start, length: at - start, flags };
  }

  private pastSoftHyphens(at: number): number {
    while (at < this.end && this.block.text[at] === SOFT_HYPHEN) at++;
    return at;
  }

  /** One drawn character matched at `at`: where the walk goes on, or -1. */
  private step(c: string, at: number, breaksHere: boolean): { at: number; hyphen: boolean } {
    const t = this.block.text;
    if (at >= this.end) return { at: -1, hyphen: false };
    if (t[at] === c) return { at: at + 1, hyphen: false };
    // A break at a soft hyphen: the engine draws `-` where the text has U+00AD.
    if (breaksHere && t[at] === SOFT_HYPHEN) return { at: at + 1, hyphen: true };
    return { at: -1, hyphen: false };
  }

  /** Whether all the text has been walked, apart from separators and a trailing raw run. */
  done(): boolean {
    while (this.pos < this.end && this.separator(this.pos)) this.pos++;
    return this.pos === this.end;
  }
}
