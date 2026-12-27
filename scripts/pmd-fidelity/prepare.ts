/**
 * The node half of the fidelity check (`scripts/pmd-fidelity.ts`): lays out
 * each sample with the vendored engine, reads its runs through `readRuns`
 * (the reader the product uses), and works out the references the browser's
 * drawing is measured against. Nothing here runs in a browser.
 *
 * References:
 * - a word's start and baseline: the engine's record;
 * - a word's end: HarfBuzz shaping of the word with the same face bytes, size
 *   and features. The engine shapes with harfrust, a HarfBuzz port, so this is
 *   a close reference, not an independent one. It is trusted only after it
 *   agrees with the engine's own gaps (`agreement`).
 */
import { readFileSync } from "node:fs";
import { type PmdBlock, parseBody } from "../../src/server/file-io/pmd/blocks.js";
import { bodyText, parseContainer } from "../../src/server/file-io/pmd/container.js";
import { PmdLayout, prepareForLayout, wasm } from "../../src/server/file-io/pmd/layout-engine.js";
import { readRuns } from "../../src/server/file-io/pmd/record-runs.js";
import { classifyGaps, type GapClass, withoutSoftHyphens } from "../../src/shared/pmd/page-gaps.js";

/** One record point is a thousandth of a point. */
const MILLI = 1000;

export interface Golden {
  runs: number;
  words: number;
  /** Block lines whose text is justified, written by hand from the sample's style. */
  justifiedBlocks: number[];
  /**
   * Lines whose words are not all in their block's text: text the layout
   * generates (page references, form values, formatted numbers) or a line
   * outside a paragraph or heading. Counted by hand, so a change either way fails.
   */
  unmatchedLines: number;
  /** Faces with words but no unjustified gap to test HarfBuzz on: widths not judged. */
  unverifiedFaces: number[];
}

export interface Word {
  text: string;
  /** Start, pt. */
  x: number;
  /** HarfBuzz advance, pt. */
  advance: number;
}

export interface Run {
  page: number;
  block: number;
  /** Baseline, pt from the page top. */
  baseline: number;
  face: number;
  /** pt */
  size: number;
  colour: string;
  features: [string, number][];
  words: Word[];
}

export interface Gap {
  run: number;
  /** The gap's left word, by index in its run; -1 when the gap is between two runs. */
  word: number;
  cls: GapClass;
  /** The engine's gap (next start minus this start) minus HarfBuzz's word and separator, pt. */
  residual: number;
  face: number;
}

export interface Sample {
  name: string;
  faces: string[];
  pages: { width: number; height: number }[];
  runs: Run[];
  gaps: Gap[];
  /** Lines left out of the agreement test: their words were not found in the block's text, or the line is outside a paragraph or heading. */
  unmatchedLines: number;
  /** Each laid-out line's runs, by index into `runs`, in x order: drawn as one line box. */
  lineRuns: number[][];
  /**
   * Per line (as `lineRuns`), per gap: what stands between the two words, from
   * the block's text: `""` for a word split in two runs, else the gap's own
   * characters (spaces and no-break spaces as they stand; a gap holding a tab
   * or a soft line end, which the page refuses, as one space). A line whose
   * words were not found in the text is drawn with one space per gap.
   */
  separators: string[][];
}

type Shaper = (face: number, text: string, size: number, features: [string, number][]) => number;

/** Run and word counts by a raw scan of the record, without `readRuns`. */
export function rawCounts(record: string): { runs: number; words: number } {
  let runs = 0;
  let words = 0;
  for (const line of record.split("\n")) {
    if (!line.startsWith("text ")) continue;
    runs++;
    words += (line.split(" ").length - 2) / 2;
  }
  return { runs, words };
}

function assets(src: string): Map<string, Buffer> {
  const parsed = parseContainer(src);
  if (!parsed.ok) throw new Error("the sample is not a .pmd container");
  const out = new Map<string, Buffer>();
  for (const s of parsed.container.sections) {
    const m = /^%PMD:asset (\S+) \S+ base64$/.exec(s.marker);
    // The first section of an id is the one the engine lays out with.
    if (m && !out.has(m[1])) out.set(m[1], Buffer.from(s.lines.join(""), "base64"));
  }
  return out;
}

/** Each paragraph's and heading's passage text, by its body line. */
function blockTexts(src: string): Map<number, string> {
  const parsed = parseContainer(src);
  if (!parsed.ok) throw new Error("the sample is not a .pmd container");
  const out = new Map<number, string>();
  const visit = (blocks: PmdBlock[]) => {
    for (const b of blocks) {
      if (b.kind === "leaf" && b.text !== undefined && b.lines[0])
        out.set(b.lines[0].abs, withoutSoftHyphens(b.text));
      if (b.kind === "quote") visit(b.children);
      if (b.kind === "list") for (const it of b.items) visit(it.children);
      if (b.kind === "leaf" && b.inner) visit(b.inner);
    }
  };
  visit(parseBody(bodyText(parsed.container)).blocks);
  return out;
}

export async function prepare(
  name: string,
  src: string,
  golden: Golden,
  shaperFor: (faces: Buffer[]) => Shaper,
): Promise<Sample & { record: string }> {
  const module = await wasm.compile(readFileSync("vendor/pmd-web/pmd.wasm"));
  const text = src.replace(/\r\n/g, "\n");
  const prepared = prepareForLayout(text);
  if (!prepared.ok) throw new Error(`${name}: the engine will not lay it out`);
  const record = new PmdLayout(module, prepared.text).record();
  const read = readRuns(record);
  const bytes = assets(text);
  const faceBytes = read.faces.map((id) => {
    const b = bytes.get(id);
    if (!b) throw new Error(`${name}: face ${id} has no asset`);
    return b;
  });
  const shape = shaperFor(faceBytes);
  const runs: Run[] = [];
  read.pages.forEach((p, page) => {
    for (const r of p.runs) {
      const size = r.size / MILLI;
      runs.push({
        page,
        block: r.block,
        baseline: r.baseline / MILLI,
        face: r.face,
        size,
        colour: r.colour,
        features: r.features,
        words: r.words.map((w) => ({
          text: w.text,
          x: w.x / MILLI,
          advance: shape(r.face, w.text, size, r.features),
        })),
      });
    }
  });
  const { gaps, unmatchedLines, separators } = agreement(runs, blockTexts(text), golden, shape);
  const lineRuns = lines(runs).map((l) => {
    const order = [...new Set(l.map((w) => w.run))];
    // Each run is drawn whole, in order, so a line's runs must not interleave in x.
    if (order.length !== l.map((w) => w.run).filter((r, i, a) => r !== a[i - 1]).length)
      throw new Error(`${name}: runs interleave on a line of block ${runs[order[0]].block}`);
    return order;
  });
  return {
    name,
    record,
    faces: faceBytes.map((b) => b.toString("base64")),
    pages: read.pages.map((p) => ({ width: p.width / MILLI, height: p.height / MILLI })),
    runs,
    gaps,
    unmatchedLines,
    separators,
    lineRuns,
  };
}

interface LineWord {
  run: number;
  word: number;
}

/** Runs that share a page, a block and a baseline, in x order: one laid-out line. */
function lines(runs: Run[]): LineWord[][] {
  const byLine = new Map<string, LineWord[]>();
  runs.forEach((r, run) => {
    const key = `${r.page} ${r.block} ${r.baseline}`;
    const line = byLine.get(key) ?? [];
    r.words.forEach((_, word) => line.push({ run, word }));
    byLine.set(key, line);
  });
  const at = (w: LineWord) => runs[w.run].words[w.word].x;
  return [...byLine.values()].map((l) => l.sort((a, b) => at(a) - at(b)));
}

function separatorAdvance(cls: GapClass, run: Run, shape: Shaper): number | null {
  if (cls.kind === "none") return 0;
  if (cls.kind === "space") return shape(run.face, " ", run.size, run.features);
  if (cls.kind === "nbsp")
    return shape(run.face, "\u00a0".repeat(cls.count), run.size, run.features);
  return null;
}

/**
 * Compare HarfBuzz with the engine's own gaps, every gap classified from the
 * block's text and the hand-written justified list, never from the gaps.
 */
function agreement(
  runs: Run[],
  texts: Map<number, string>,
  golden: Golden,
  shape: Shaper,
): { gaps: Gap[]; unmatchedLines: number; separators: string[][] } {
  const gaps: Gap[] = [];
  const separators: string[][] = [];
  let unmatchedLines = 0;
  const walked = new Map<number, number>();
  const all = lines(runs);
  const last = new Map<number, number>();
  all.forEach((l, i) => last.set(runs[l[0].run].block, i));
  all.forEach((line, i) => {
    separators[i] = line.slice(1).map(() => " ");
    const block = runs[line[0].run].block;
    const text = texts.get(block);
    // A line outside a paragraph or heading (a running head, a list marker, a
    // table cell) has no passage text to find its words in: counted with the
    // unmatched lines, never dropped, so a change in how many leave fails.
    if (text === undefined || block <= 0) {
      unmatchedLines++;
      return;
    }
    const justified = golden.justifiedBlocks.includes(block) && last.get(block) !== i;
    const words = line.map((w) => withoutSoftHyphens(runs[w.run].words[w.word].text));
    // After an unmatched line the walk no longer knows where it is in the
    // block's text: a later line could anchor inside the unmatched one's
    // text and take its gap classes from there. The rest of the block is
    // left out too, and counted.
    const from = walked.get(block);
    const found = from === -1 ? null : classifyGaps(text, words, justified, from ?? 0);
    if (!found) {
      walked.set(block, -1);
      unmatchedLines++;
      return;
    }
    walked.set(block, found.next);
    // The gap's own characters, as the editable page draws them. A tab or a
    // soft line end between two words makes the page refuse the block
    // (`blockModel`), so such a gap is drawn as one space: drawn as itself
    // under white-space: pre it would be a tab stop or a line break.
    separators[i] = found.raw.map((r) => (/[\t\n]/.test(r) ? " " : r));
    found.classes.forEach((cls, k) => {
      const left = line[k];
      const right = line[k + 1];
      const run = runs[left.run];
      const sep = separatorAdvance(cls, run, shape);
      if (sep === null) return;
      const engineGap = runs[right.run].words[right.word].x - run.words[left.word].x;
      // At a run boundary the space may be in either run's style (after a
      // code span it is the body's, before a bold word the left run's), and
      // the record does not say which. Where the two styles' spaces differ the
      // gap tests neither face: picking the residual that fits better would
      // let a face's real disagreement hide behind the other's space.
      if (left.run !== right.run) {
        const other = separatorAdvance(cls, runs[right.run], shape);
        if (other === null || Math.abs(other - sep) > 1e-9) return;
      }
      const residual = engineGap - run.words[left.word].advance - sep;
      gaps.push({
        run: left.run,
        word: left.run === right.run ? left.word : -1,
        cls,
        residual,
        face: run.face,
      });
    });
  });
  return { gaps, unmatchedLines, separators };
}

/** For debugging: the worst gaps of a sample with their words. */
export function worstGaps(s: Sample, n: number): string[] {
  return [...s.gaps]
    .sort((a, b) => Math.abs(b.residual) - Math.abs(a.residual))
    .slice(0, n)
    .map((g) => {
      const r = s.runs[g.run];
      const w = g.word >= 0 ? r.words[g.word].text : r.words[r.words.length - 1].text;
      return `${g.residual.toFixed(4)} pt ${g.cls.kind} block ${r.block} after "${w}"`;
    });
}
