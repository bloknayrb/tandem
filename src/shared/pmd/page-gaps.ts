/**
 * The gaps between the words of an editable page (ADR "Editing a .pmd on its
 * laid-out pages", rule 1): every word's start comes from the engine's
 * record. A gap made of separator text is drawn as its first character's
 * letter-spacing (`letterSpacingOf`), its other characters with no width; a
 * word split in two runs has an empty box between them. One function computes them for the product and for the
 * fidelity check (`scripts/pmd-fidelity.ts`), so the check measures what the
 * product draws.
 *
 * Lengths here are CSS px. The browser lays out in LayoutUnits of 1/64 px of
 * the zoomed page, so a target is snapped to that grid before a gap is taken
 * from it.
 */

/**
 * The letter-spacing that draws `gap` on a separator character whose own
 * glyph advance, read back with no letter-spacing, is `advance` CSS px.
 */
export function letterSpacingOf(gap: GapStyle, advance: number): number {
  return gap.width + gap.marginStart - advance;
}

/** `v` CSS px snapped to the 1/64 px grid of a page drawn at `zoom`. */
export function snap64(v: number, zoom: number): number {
  const unit = 64 * zoom;
  return Math.round(v * unit) / unit;
}

export interface GapStyle {
  /** The gap's width, never negative (an empty box's width, or the lettered character's advance plus letter-spacing). */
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
  // The gap itself is snapped too: a width that is not a whole number of
  // LayoutUnits is truncated to one, which loses up to a unit per gap and
  // drifts along the line (measured at CSS zoom 0.9 and 1.8).
  return styleOf(snap64(snap64(nextStart, zoom) - end, zoom), zoom);
}

/**
 * A snapped gap as the length to send. A whole number of LayoutUnits k is
 * not exact in binary, and the browser applies the zoom in floats and then
 * truncates toward zero, so k / (64 · zoom) can land on k − 1 (k = 23 at CSS
 * zoom 0.9 comes to 22.9999). The length sent is a quarter unit further from
 * zero, which truncation and rounding both bring back to k.
 */
function styleOf(g: number, zoom: number): GapStyle {
  const unit = 64 * zoom;
  const k = Math.round(g * unit);
  if (k === 0) return { width: 0, marginStart: 0 };
  const sent = (k + Math.sign(k) * 0.25) / unit;
  return k < 0 ? { width: 0, marginStart: sent } : { width: sent, marginStart: 0 };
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
  // The quarter unit is rounded away from the sent length first, so a miss
  // of a fraction of a unit rounds from the whole units the browser applied.
  const applied = snap64(gap.width + gap.marginStart, zoom);
  return styleOf(snap64(applied + (snap64(target, zoom) - measured), zoom), zoom);
}

/**
 * What stands between two words in the block's own text:
 * - `none`: nothing, the record split one word into two runs;
 * - `space`: collapsible white space (spaces, tabs, a soft line end), which
 *   lays out as one space, as CSS `white-space: normal` collapses it;
 * - `nbsp`: `count` no-break spaces, which never collapse;
 * - `justified`: spaces on a line the engine stretches, whose gap is wider.
 */
export type GapClass =
  | { kind: "none" }
  | { kind: "space" }
  | { kind: "nbsp"; count: number }
  | { kind: "justified" };

/**
 * Each gap's class for `words` (one line, in order), found in `text` (the
 * block's plain text) by walking it word by word. Never read from the gaps
 * themselves, so a check that compares gaps with a shaper is not circular.
 * `justified` is the block's alignment and whether this is not its last line.
 * Returns null when a word is not where the walk expects it: the line is then
 * left out of the comparison, never guessed. Soft hyphens (U+00AD) are not
 * text: a word broken at one is two words with nothing between them, so
 * callers pass `text` and `words` with them removed (`withoutSoftHyphens`).
 * `raw` holds each gap's characters as they stand in `text`.
 */
export function classifyGaps(
  text: string,
  words: readonly string[],
  justified: boolean,
  from = 0,
): { classes: GapClass[]; raw: string[]; next: number } | null {
  // Only separators a class names are walked over; anything else between two
  // words (a thin space, a mix of space kinds) makes the line unmatched.
  // An empty word (one made only of soft hyphens) matches everywhere, and the
  // candidate scan below would never move past the end on it.
  if (words.length === 0 || words.some((w) => w === "")) return null;
  // The first word starts a word: where the walk left off (a line broken
  // inside a word), after a separator, a hyphen, a dash or a slash (characters
  // a line can break after), or at the block's start.
  // Never inside an earlier word ("in" inside "within"). A candidate whose walk
  // fails gives way to the next ("in" of "inside" before "in the end").
  for (let at = text.indexOf(words[0], from); at >= 0; at = text.indexOf(words[0], at + 1)) {
    if (
      at > from &&
      !SEPARATOR.test(text[at - 1]) &&
      !/[-\u00ad\u2010\u2013\u2014/]/.test(text[at - 1])
    )
      continue;
    const found = walkFrom(text, words, justified, at);
    if (found) return found;
  }
  return null;
}

function walkFrom(
  text: string,
  words: readonly string[],
  justified: boolean,
  start: number,
): { classes: GapClass[]; raw: string[]; next: number } | null {
  let at = start;
  const classes: GapClass[] = [];
  const raw: string[] = [];
  for (let k = 0; k + 1 < words.length; k++) {
    let p = at + words[k].length;
    const gapStart = p;
    while (p < text.length && SEPARATOR.test(text[p])) p++;
    if (!text.startsWith(words[k + 1], p)) return null;
    const cls = gapClass(text.slice(gapStart, p), justified);
    if (!cls) return null;
    classes.push(cls);
    raw.push(text.slice(gapStart, p));
    at = p;
  }
  return { classes, raw, next: at + words[words.length - 1].length };
}

const SEPARATOR = /[ \t\n\u00a0]/;

/** The class of what stands between two words, or null for a mix this does not name. */
function gapClass(between: string, justified: boolean): GapClass | null {
  if (between === "") return { kind: "none" };
  // On a justified line a no-break space may be stretched too (CSS stretches
  // it; whether the engine does is not known yet), so its width is unknown.
  if (/^\u00a0+$/.test(between)) return justified ? null : { kind: "nbsp", count: between.length };
  if (!/^[ \t\n]+$/.test(between)) return null;
  return justified ? { kind: "justified" } : { kind: "space" };
}

/** `s` without its soft hyphens, which a laid-out line never shows between two words. */
export function withoutSoftHyphens(s: string): string {
  return s.replaceAll("\u00ad", "");
}
