/**
 * The gaps between the words of an editable page (ADR "Editing a .pmd on its
 * laid-out pages", rule 1): every word's start comes from the engine's
 * record, and each gap between two words is an empty inline-block whose size
 * the editor sets. One function computes them for the product and for the
 * fidelity check (`scripts/pmd-fidelity.mjs`), so the check measures what the
 * product draws.
 *
 * Lengths here are CSS px. The browser lays out in LayoutUnits of 1/64 px of
 * the zoomed page, so a target is snapped to that grid before a gap is taken
 * from it.
 */

/** `v` CSS px snapped to the 1/64 px grid of a page drawn at `zoom`. */
export function snap64(v: number, zoom: number): number {
  const unit = 64 * zoom;
  return Math.round(v * unit) / unit;
}

export interface GapStyle {
  /** The inline-block's width, never negative. */
  width: number;
  /** `margin-inline-start`: the part of a negative gap a width cannot hold. */
  marginStart: number;
}

/**
 * The gap that puts the next word at `nextStart` when this word ends at
 * `end` (read back with `Range`, not predicted). A gap may be negative: the
 * record can split one word into two runs, and a negative CSS width is
 * dropped, so the rest goes in the margin.
 */
export function gapStyle(nextStart: number, end: number, zoom: number): GapStyle {
  const g = snap64(nextStart, zoom) - end;
  return g < 0 ? { width: 0, marginStart: g } : { width: g, marginStart: 0 };
}

/**
 * The same gap after a second read: the next word landed at `measured`
 * instead of `target`, so the gap moves by the difference.
 */
export function correctGap(
  gap: GapStyle,
  target: number,
  measured: number,
  zoom: number,
): GapStyle {
  const g = gap.width + gap.marginStart + (snap64(target, zoom) - measured);
  return g < 0 ? { width: 0, marginStart: g } : { width: g, marginStart: 0 };
}

/**
 * What stands between two words in the block's own text:
 * - `none`: nothing, the record split one word into two runs;
 * - `spaces`: that many plain spaces (`count`);
 * - `nbsp`: one or more no-break spaces;
 * - `justified`: spaces on a line the engine stretches, whose gap is wider.
 */
export type GapClass =
  | { kind: "none" }
  | { kind: "spaces"; count: number }
  | { kind: "nbsp" }
  | { kind: "justified" };

/**
 * Each gap's class for `words` (one line, in order), found in `text` (the
 * block's plain text) by walking it word by word. Never read from the gaps
 * themselves, so a check that compares gaps with a shaper is not circular.
 * `justified` is the block's alignment and whether this is not its last line.
 * Returns null when a word is not where the walk expects it: the line is then
 * left out of the comparison, never guessed.
 */
export function classifyGaps(
  text: string,
  words: readonly string[],
  justified: boolean,
  from = 0,
): { classes: GapClass[]; next: number } | null {
  let at = text.indexOf(words[0] ?? "", from);
  if (at < 0 || words.length === 0) return null;
  const classes: GapClass[] = [];
  for (let k = 0; k + 1 < words.length; k++) {
    let p = at + words[k].length;
    const start = p;
    while (p < text.length && /\s/.test(text[p])) p++;
    if (!text.startsWith(words[k + 1], p)) return null;
    classes.push(gapClass(text.slice(start, p), justified));
    at = p;
  }
  return { classes, next: at + words[words.length - 1].length };
}

function gapClass(between: string, justified: boolean): GapClass {
  if (between === "") return { kind: "none" };
  if (/^\u00a0+$/.test(between)) return { kind: "nbsp" };
  if (justified) return { kind: "justified" };
  if (/^ +$/.test(between)) return { kind: "spaces", count: between.length };
  return { kind: "justified" };
}
