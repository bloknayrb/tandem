/**
 * The editable page's layout model (page-editing plan step 4, ADR-063 rule 1):
 * one paired block's runs turned into the lines, words and decoration pieces
 * the editor draws them with. Pure: no DOM, no ProseMirror, so the product's
 * plugin and the fidelity check build the same pieces, and the unit suite can
 * pin them.
 *
 * Offsets are into the block's text as `textOfNode` reads it (each inline
 * leaf one character), which is also the block's ProseMirror positions less
 * the block's start. Lengths are CSS px from the page's left and top edges.
 *
 * The gap shape (the spike's Shape C): a gap's first character keeps its
 * glyph and carries the letter-spacing that brings the next word to its
 * record start; the gap's other characters are drawn with no width. The
 * caret after the gap is then drawn at the next word's start, which an
 * inline-block around the space did not do (it drew the caret at the space
 * glyph's end).
 *
 * Fails closed: anything the model cannot draw exactly (a word out of order
 * or out of the text, a character between two words that is not a space,
 * a no-break space or a soft line end the editor draws as a space (a tab,
 * drawn as itself under white-space: pre, would be a tab stop), a line the
 * engine ends with a hyphen it draws itself) returns null, and the block
 * flows the browser's way.
 */

/** One record point is a thousandth of a point; one point is 4/3 CSS px. */
/** CSS pixels per point. */
export const PX_PER_PT = 96 / 72;
const PX_PER_MILLI = PX_PER_PT / 1000;

import { LEAF_CHAR } from "./block-digest.js";

/** `WORD_HYPHEN` in `server/file-io/pmd/block-runs.ts`: the engine draws a hyphen after this word. */
const WORD_HYPHEN = 1;

/**
 * A language tag as `readRuns` admits one (BCP 47's shape, without private
 * use): the window sets it as an element's `lang` attribute, so it is checked
 * on both sides of the wire. The server keeps its own copy (`LANG` in
 * `record-runs.ts`, which the pages worker's pinned import graph keeps from
 * importing this module); a test holds the two equal.
 */
export const LANG_TAG = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8}){0,7}$/;

/** A run as the wire carries it (`RunLine` in `client/utils/pmd-runs.ts`). */
export interface WireRun {
  page: number;
  baseline: number;
  face: number;
  size: number;
  colour: string;
  features: [string, number][];
  lang: string | null;
  words: [offset: number, length: number, x: number, flags: number][];
}

export interface ModelRun {
  face: number;
  /** pt */
  size: number;
  colour: string;
  features: [string, number][];
  lang: string | null;
}

export interface ModelWord {
  from: number;
  to: number;
  /** Record start, CSS px from the page's left edge. */
  x: number;
  run: number;
}

export interface ModelLine {
  page: number;
  /** CSS px from the page's top edge. */
  baseline: number;
  words: ModelWord[];
}

export interface ModelBlock {
  runs: ModelRun[];
  lines: ModelLine[];
  /** The block's text length: gap characters before its first word or after its last are drawn with no width. */
  length: number;
  /** Where the drawn text ends (`blockModel`'s `drawn`); `length` without a hidden tail. */
  drawn: number;
  /** Offsets of the hard line breaks, ascending: each between two lines, drawn as the editor's own break. */
  breaks: number[];
  /** The block's text, as `blockModel` was given it. */
  text: string;
}

/**
 * Characters that may stand between two words (on one line or across a line
 * end). Never a tab: the gap's first character is drawn as itself under
 * `white-space: pre`, where a tab is a tab stop. A soft line end (`\n`) may
 * stand there only at an offset the caller names in `softs`, where the editor
 * draws it as a space (`.pmd-soft`, `white-space: normal`); anywhere else it
 * would break the line, and the block is refused.
 */
const GAP_CHAR = /^[ \u00a0]$/;
/** Characters that may stand before a block's first word or after its last: never a soft line end. */
const EDGE_CHAR = /^[ \u00a0]$/;

/**
 * The model of one block from its runs, or null when it cannot be drawn
 * exactly. Lines are the runs grouped by page and baseline, in text order;
 * the words of a line in text order. Words must not overlap, must lie in
 * `text`, and what stands between two consecutive words of the block must be
 * gap characters only.
 *
 * `drawn` is where the text the engine draws ends: a heading's trailing
 * `{#id}` (`headingIdTail`) is in the editor's text but never on the page.
 * No word may reach past it, and what lies after it is drawn with no width.
 * `breaks` are the offsets of the block's hard line breaks (`LEAF_CHAR`s that
 * are a `hardBreak`): one may stand only between a line's last word and the
 * next line's first, where the engine broke the line too.
 */
export function blockModel(
  text: string,
  wire: readonly WireRun[],
  opts: { drawn?: number; breaks?: readonly number[]; softs?: readonly number[] } = {},
): ModelBlock | null {
  const drawn = opts.drawn ?? text.length;
  const softs = softSet(text, opts.softs);
  const breaks = [...new Set(opts.breaks ?? [])].sort((a, b) => a - b);
  if (wire.length === 0 || !optsInRange(text, drawn, breaks)) return null;
  const runs: ModelRun[] = [];
  const byLine = new Map<string, ModelLine>();
  for (const r of wire) {
    if (r.words.length === 0 || !runInRange(r)) return null;
    const run =
      runs.push({
        face: r.face,
        size: r.size / 1000,
        colour: r.colour,
        features: r.features,
        lang: r.lang,
      }) - 1;
    const key = `${r.page}:${r.baseline}`;
    let line = byLine.get(key);
    if (!line) {
      line = { page: r.page, baseline: r.baseline * PX_PER_MILLI, words: [] };
      byLine.set(key, line);
    }
    for (const word of r.words) {
      const w = modelWord(text, word, run);
      if (!w) return null;
      line.words.push(w);
    }
  }
  const lines = [...byLine.values()];
  for (const l of lines) l.words.sort((a, b) => a.from - b.from);
  lines.sort((a, b) => a.words[0].from - b.words[0].from);
  if (lines.some((l) => l.words.some((w) => w.to > drawn))) return null;
  return inOrder(text, lines, drawn, new Set(breaks), softs)
    ? { runs, lines, length: text.length, drawn, breaks, text }
    : null;
}

/** The soft line ends named, only where the text holds a `\n` (the offsets come from another walk). */
function softSet(text: string, softs: readonly number[] = []): Set<number> {
  return new Set(softs.filter((i) => text[i] === "\n"));
}

/** `drawn` inside the text, and every break a leaf character before it. */
function optsInRange(text: string, drawn: number, breaks: readonly number[]): boolean {
  if (!Number.isInteger(drawn) || drawn < 0 || drawn > text.length) return false;
  return breaks.every((b) => Number.isInteger(b) && b >= 0 && b < drawn && text[b] === LEAF_CHAR);
}

/**
 * The run's page, baseline, size and language as `readRuns` admits them
 * (sizes 1 to 1000 pt, in thousandths): a block whose run is outside them is
 * refused here, so no builder downstream sees a NaN, a zero size or a tag
 * that is not one.
 */
function runInRange(r: WireRun): boolean {
  return (
    Number.isInteger(r.page) &&
    r.page >= 0 &&
    Number.isFinite(r.baseline) &&
    Number.isFinite(r.size) &&
    r.size >= 1000 &&
    r.size <= 1_000_000 &&
    (r.lang === null || (typeof r.lang === "string" && LANG_TAG.test(r.lang)))
  );
}

/**
 * A word must start on a whole character: not on the second half of a
 * surrogate pair, and not on a combining mark (either would mean the record
 * split one character between two words or runs).
 */
function startsWhole(text: string, at: number): boolean {
  const c = text.charCodeAt(at);
  if (c >= 0xdc00 && c <= 0xdfff) return false;
  return !/^\p{M}/u.test(text.slice(at, at + 1));
}

/**
 * The end of the character starting at `at`: its whole code point and the
 * combining marks after it, so a decoration over a word's first character
 * neither splits a surrogate pair nor parts a letter from its accent.
 */
export function charEnd(text: string, at: number): number {
  const cp = text.codePointAt(at);
  let end = at + (cp !== undefined && cp > 0xffff ? 2 : 1);
  while (end < text.length && /^\p{M}/u.test(String.fromCodePoint(text.codePointAt(end) ?? 0)))
    end += (text.codePointAt(end) ?? 0) > 0xffff ? 2 : 1;
  return end;
}

/** One wire word checked against the block's text, or null to refuse the block. */
function modelWord(
  text: string,
  [offset, length, x, flags]: WireRun["words"][number],
  run: number,
): ModelWord | null {
  if (!Number.isInteger(offset) || !Number.isInteger(length) || length < 1) return null;
  if (offset < 0 || offset + length > text.length || !Number.isFinite(x)) return null;
  if (flags & WORD_HYPHEN) return null;
  if (!startsWhole(text, offset)) return null;
  return { from: offset, to: offset + length, x: x * PX_PER_MILLI, run };
}

/**
 * The block's words, in text order, do not overlap; only gap characters stand
 * between them or before the first and after the last; and they are drawn in
 * reading order (rule 8): x strictly increasing within a line, and each line
 * strictly after the one before in (page, baseline). Anything else, such as
 * right-to-left text or a line drawn above its predecessor, is refused.
 */
function inOrder(
  text: string,
  lines: readonly ModelLine[],
  drawn: number,
  breaks: ReadonlySet<number>,
  softs: ReadonlySet<number>,
): boolean {
  const gap = (i: number) => GAP_CHAR.test(text[i]) || softs.has(i);
  const gapsOnly = (from: number, to: number) => {
    for (let i = from; i < to; i++) if (!gap(i)) return false;
    return true;
  };
  const edgesOnly = (from: number, to: number) => {
    for (let i = from; i < to; i++) if (!EDGE_CHAR.test(text[i])) return false;
    return true;
  };
  // Between two lines: gap characters around at most one hard break.
  const lineGap = (from: number, to: number) => {
    let seen = 0;
    for (let i = from; i < to; i++) {
      if (breaks.has(i)) seen++;
      else if (!gap(i)) return false;
    }
    return seen <= 1;
  };
  let prev: ModelWord | null = null;
  let prevLine: ModelLine | null = null;
  for (const l of lines) {
    if (prevLine && !lineAfter(prevLine, l)) return false;
    prevLine = l;
    for (const [k, w] of l.words.entries()) {
      if (k > 0 && !(w.x > l.words[k - 1].x)) return false;
      const between = k === 0 ? lineGap : gapsOnly;
      if (prev && (w.from < prev.to || !between(prev.to, w.from))) return false;
      prev = w;
    }
  }
  // No soft line end at either end: drawn with no width, it could still end a line.
  return (
    lines.length > 0 && edgesOnly(0, lines[0].words[0].from) && edgesOnly(prev?.to ?? 0, drawn)
  );
}

/** A line strictly after another; a second column on the same page is refused (rule 8: columns unsupported). */
function lineAfter(a: ModelLine, b: ModelLine): boolean {
  return b.page > a.page || (b.page === a.page && b.baseline > a.baseline);
}

/** A decoration piece: where it goes and what it is. Ids are stable for one pairing. */
export type Piece =
  /** A run's style over its text and the gap after it. */
  | { kind: "run"; from: number; to: number; run: number }
  /** The first character of a gap inside a line: its letter-spacing is the gap's `id`. */
  | { kind: "gap"; at: number; id: string }
  /** A gap character drawn with no width: a gap's others, and the break space at a line's end. */
  | { kind: "zero"; at: number }
  /** Text after `drawn` (a heading's `{#id}`), drawn with no width as one piece. */
  | { kind: "hidden"; from: number; to: number }
  /**
   * A word's first character, `at` to `to` (`charEnd`: a whole code point and
   * its combining marks), carrying a margin: a line's x, or the `none` gap of
   * a word split in two runs.
   */
  | { kind: "margin"; at: number; to: number; id: string }
  /**
   * The block spacer before a line, the first line's included: its height
   * (`id`) places the line's baseline, so every vertical length is a spacer's
   * height, set on the spacer's own element without touching a stylesheet.
   */
  | { kind: "break"; at: number; id: string }
  /** The zero-size baseline mark at a line's start, read back for its baseline. */
  | { kind: "mark"; at: number; id: string };

/**
 * The pieces that draw `block`, ids prefixed with `prefix` (the pairing's
 * key, so a new layout of the same pairing keeps its ids). A run covers its
 * words and the gap after its last word on the line, so the gap's glyph is
 * drawn in that run's face; the last run of a line also covers the break
 * space after it.
 */
export function pieces(block: ModelBlock, prefix: string): Piece[] {
  const { text } = block;
  const out: Piece[] = [];
  block.lines.forEach((line, li) => {
    const first = line.words[0];
    const next = block.lines[li + 1]?.words[0];
    // Line 0's spacer comes before any gap characters ahead of the first word:
    // after them, a block-level spacer would push them onto a line box of their
    // own above line 0.
    out.push({ kind: "break", at: li === 0 ? 0 : first.from, id: `${prefix}-s${li}` });
    out.push({ kind: "mark", at: first.from, id: `${prefix}-m${li}` });
    out.push({
      kind: "margin",
      at: first.from,
      // Never past the word: a run boundary may fall inside a character's marks.
      to: Math.min(charEnd(text, first.from), first.to),
      id: `${prefix}-l${li}`,
    });
    // Gap characters before the block's first word ride in its first run, drawn with no width.
    let runStart = li === 0 ? 0 : first.from;
    if (li === 0) for (let p = 0; p < first.from; p++) out.push({ kind: "zero", at: p });
    line.words.forEach((w, k) => {
      const after = line.words[k + 1];
      const gapEnd = after ? after.from : (next?.from ?? block.length);
      if (!after || after.run !== w.run) {
        out.push({ kind: "run", from: runStart, to: gapEnd, run: w.run });
        runStart = gapEnd;
      }
      if (!after) {
        // A hard break is the editor's own element: it breaks the line, and no width is set on it.
        for (let p = w.to; p < Math.min(gapEnd, block.drawn); p++)
          if (!block.breaks.includes(p)) out.push({ kind: "zero", at: p });
        if (!next && block.drawn < block.length)
          out.push({ kind: "hidden", from: block.drawn, to: block.length });
        return;
      }
      const id = `${prefix}-g${li}-${k}`;
      if (gapEnd === w.to) {
        out.push({
          kind: "margin",
          at: after.from,
          to: Math.min(charEnd(text, after.from), after.to),
          id,
        });
        return;
      }
      out.push({ kind: "gap", at: w.to, id });
      for (let p = w.to + 1; p < gapEnd; p++) out.push({ kind: "zero", at: p });
    });
  });
  return out;
}
