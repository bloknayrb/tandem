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
import { type BodyPaths, pathAt } from "./layout-hits.js";
import { blockedOwners, DOC_STRIP_BUDGET, StripBudget, type StripPage } from "./page-strip.js";
import { type RecordPage, type RecordRun, type RecordRuns, readRuns } from "./record-runs.js";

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
   * How many of the editor's top-level blocks held this digest when the
   * layout was merged, and which of them (from 0, in document order) this
   * is: the window pairs its k-th block of a digest with `copy` k, and only
   * while it holds exactly `copies` of them (rule 3), whatever page range or
   * dropped block an answer leaves out.
   */
  copies: number;
  copy: number;
  /** Reserved: the record does not state alignment, so justified gaps stay unclassified. */
  align: null;
  runs: BlockRun[];
}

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
}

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
}

function leanPage(p: RecordPage): StripPage {
  return {
    marks: p.marks,
    runs: p.runs.map((r) => ({
      baseline: r.baseline,
      size: r.size,
      colour: r.colour,
      words: r.words.map((w) => ({ x: w.x })),
    })),
  };
}

interface Grouped {
  ordinal: number;
  runs: { page: number; run: RecordRun; first: number }[];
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
  const copies = copiesOf(editor.texts);
  const blocks: KeptRunBlock[] = [];
  for (const [t, g] of grouped) {
    const text = editor.texts[map[t]];
    if (!text || (text.type === "heading") !== paths.levels[t] > 0) continue;
    if (text.level !== paths.levels[t]) continue;
    const block = matchBlock(
      g,
      text,
      copies.get(text.digest)!.length,
      copies.get(text.digest)!.indexOf(map[t]),
    );
    if (block) blocks.push(block);
  }
  delete why.cause;
  const pages = read.pages.map(leanPage);
  const blocked = blockedBlocks(blocks, pages);
  return {
    faces: read.faces,
    blocks: blocks.filter((b) => !blocked.has(b.ordinal)).sort((a, b) => a.ordinal - b.ordinal),
    pages,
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

/** Each digest's editor blocks, by top-level index in document order. */
function copiesOf(texts: EditorBlocks["texts"]): Map<string, number[]> {
  const out = new Map<string, number[]>();
  texts.forEach((t, i) => {
    if (!t) return;
    const same = out.get(t.digest);
    if (same) same.push(i);
    else out.set(t.digest, [i]);
  });
  return out;
}

/** Every run of a depth-1 block, by its laid-out top-level index; null past the word cap. */
function groupByBlock(
  read: RecordRuns,
  paths: BodyPaths,
  maxWords: number,
): Map<number, Grouped> | null {
  const out = new Map<number, Grouped>();
  const skipped = new Set<number>();
  let words = 0;
  read.pages.forEach((p, page) => {
    let first = 0;
    for (const run of p.runs) {
      const at = first;
      first += run.words.length;
      words += run.words.length;
      if (run.block <= 0) continue; // a running head, a marker, generated furniture
      const k = pathAt(paths, run.block);
      const path = paths.paths[k];
      // The record names a block by its first line: anything else is a block
      // inside a container (a list item, a quote), not drawn here yet.
      if (k < 0 || paths.starts[k] !== run.block || path.length !== 1) {
        if (k >= 0) skipped.add(paths.paths[k][0]);
        continue;
      }
      const g = out.get(path[0]) ?? { ordinal: out.size, runs: [] };
      g.runs.push({ page, run, first: at });
      out.set(path[0], g);
    }
  });
  if (words > maxWords) return null;
  // A top-level block some of whose runs belong to a nested block is a container.
  for (const t of skipped) out.delete(t);
  return out;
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
  return {
    ordinal: g.ordinal,
    digest: text.digest,
    copies,
    copy,
    align: null,
    runs,
    firstWord: g.runs.map((r) => r.first),
  };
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
