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
 * tab, soft line end or no-break space, a line the engine ends with a
 * hyphen it draws itself) returns null, and the block flows the browser's way.
 */

/** One record point is a thousandth of a point; one point is 4/3 CSS px. */
const PX_PER_MILLI = 96 / 72 / 1000;

/** `WORD_HYPHEN` in `server/file-io/pmd/block-runs.ts`: the engine draws a hyphen after this word. */
const WORD_HYPHEN = 1;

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
}

/** Characters that may stand between two words of one line. */
const GAP_CHAR = /^[ \t\n\u00a0]$/;

/**
 * The model of one block from its runs, or null when it cannot be drawn
 * exactly. Lines are the runs grouped by page and baseline, in text order;
 * the words of a line in text order. Words must not overlap, must lie in
 * `text`, and what stands between two consecutive words of the block must be
 * gap characters only.
 */
export function blockModel(text: string, wire: readonly WireRun[]): ModelBlock | null {
  if (wire.length === 0) return null;
  const runs: ModelRun[] = [];
  const byLine = new Map<string, ModelLine>();
  for (const r of wire) {
    if (r.words.length === 0) return null;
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
  return inOrder(text, lines) ? { runs, lines } : null;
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
  return { from: offset, to: offset + length, x: x * PX_PER_MILLI, run };
}

/** The block's words, in order, do not overlap, and only gap characters stand between them. */
function inOrder(text: string, lines: readonly ModelLine[]): boolean {
  let prev: ModelWord | null = null;
  for (const l of lines)
    for (const w of l.words) {
      if (prev) {
        if (w.from < prev.to) return false;
        for (let i = prev.to; i < w.from; i++) if (!GAP_CHAR.test(text[i])) return false;
      }
      prev = w;
    }
  return true;
}

/** A decoration piece: where it goes and what it is. Ids are stable for one pairing. */
export type Piece =
  /** A run's style over its text and the gap after it. */
  | { kind: "run"; from: number; to: number; run: number }
  /** The first character of a gap inside a line: its letter-spacing is the gap's `id`. */
  | { kind: "gap"; at: number; id: string }
  /** A gap character drawn with no width: a gap's others, and the break space at a line's end. */
  | { kind: "zero"; at: number }
  /** A word's first character carrying a margin: a line's x, or the `none` gap of a word split in two runs. */
  | { kind: "margin"; at: number; id: string }
  /** The block spacer before a line other than the first: its height is `id`. */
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
  const out: Piece[] = [];
  block.lines.forEach((line, li) => {
    const first = line.words[0];
    const next = block.lines[li + 1]?.words[0];
    if (li > 0) out.push({ kind: "break", at: first.from, id: `${prefix}-s${li}` });
    out.push({ kind: "mark", at: first.from, id: `${prefix}-m${li}` });
    out.push({ kind: "margin", at: first.from, id: `${prefix}-l${li}` });
    let runStart = first.from;
    line.words.forEach((w, k) => {
      const after = line.words[k + 1];
      const gapEnd = after ? after.from : (next?.from ?? w.to);
      if (!after || after.run !== w.run) {
        out.push({ kind: "run", from: runStart, to: gapEnd, run: w.run });
        runStart = gapEnd;
      }
      if (!after) {
        for (let p = w.to; p < gapEnd; p++) out.push({ kind: "zero", at: p });
        return;
      }
      const id = `${prefix}-g${li}-${k}`;
      if (gapEnd === w.to) {
        out.push({ kind: "margin", at: after.from, id });
        return;
      }
      out.push({ kind: "gap", at: w.to, id });
      for (let p = w.to + 1; p < gapEnd; p++) out.push({ kind: "zero", at: p });
    });
  });
  return out;
}
