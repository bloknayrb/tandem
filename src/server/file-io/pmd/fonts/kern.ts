/**
 * A legacy `kern` table, read and written again by Tandem as horizontal
 * format 0 subtables, so the shaper applies a face's legacy kerning the way
 * it applied the file's (ADR-063 rule 5). It stays a `kern` table rather than
 * becoming a GPOS lookup because the shaper treats the two differently:
 * HarfBuzz and harfrust apply `kern` skipping marks, only when GPOS has no
 * `kern` feature, and keep fallback mark positioning while a face has no GPOS.
 *
 * Read: the OpenType (version 0) form only, and from it horizontal,
 * in-stream format 0 subtables. Their pairs are summed, as the shaper sums
 * subtables (it ignores the override and minimum bits). Dropped: Apple's
 * version 1 table, vertical, cross-stream and format 2 or 3 subtables.
 *
 * `kern` is optional, so a fault in it never refuses the face: a pair naming
 * a glyph past the face's count is skipped, as the shaper's lookup never
 * matches it; a subtable too short for its pairs, or whose pairs are out of
 * order, is skipped; a length running past the table ends the walk, keeping
 * the subtables before it. A face that also has GPOS keeps its `kern` too, because the shaper
 * applies `kern` whenever GPOS has no `kern` feature.
 */

import { FontRefusal, Reader, Writer } from "./sfnt.js";

/** First glyph to second glyph to the x-advance adjustment, in font units. */
export type KernPairs = Map<number, Map<number, number>>;

const MAX_PAIRS = 200_000;
const HORIZONTAL = 0x01;
const CROSS_STREAM = 0x04;

/** The face's usable kerning, or an empty map when the table is unusable. */
export function readKern(b: Uint8Array, numGlyphs: number): KernPairs {
  try {
    return readPairs(new Reader(b, "kern"), numGlyphs);
  } catch (e) {
    if (e instanceof FontRefusal) return new Map();
    throw e;
  }
}

function readPairs(r: Reader, numGlyphs: number): KernPairs {
  const pairs: KernPairs = new Map();
  if (r.u16(0) !== 0) return pairs;
  const count = r.u16(2);
  let at = 4;
  let total = 0;
  for (let t = 0; t < count && at < r.length; t++) {
    // As read-fonts walks them: each subtable's stored length, except that
    // the last runs to the end of the table (fonts use that to pass the u16
    // limit). A header cut short, a zero length, or one past the table's
    // end ends the walk, keeping the subtables before it; a subtable that
    // then fails to parse is skipped.
    if (at + 4 > r.length) break;
    const length = t === count - 1 ? r.length - at : r.u16(at + 2);
    if (length === 0 || at + length > r.length) break;
    if (length >= 14 && usable(r, at, length)) {
      const n = r.u16(at + 6);
      if (total + n > MAX_PAIRS) break;
      if (readFormat0(r, at + 6, numGlyphs, pairs)) total += n;
    }
    at += length;
  }
  return pairs;
}

/** A horizontal, in-stream format 0 subtable with room for its pairs. */
function usable(r: Reader, at: number, length: number): boolean {
  const coverage = r.u16(at + 4);
  if (coverage >> 8 !== 0 || (coverage & (HORIZONTAL | CROSS_STREAM)) !== HORIZONTAL) return false;
  return 14 + 6 * r.u16(at + 6) <= length;
}

/**
 * Adds one subtable's pairs, or none when its pairs are not in strictly
 * increasing order: the shaper binary-searches them, so in such a subtable
 * which pairs it finds depends on the search, and Tandem keeps none rather
 * than guess. Returns whether the subtable was kept.
 */
function readFormat0(r: Reader, at: number, numGlyphs: number, pairs: KernPairs): boolean {
  const n = r.u16(at);
  let previous = -1;
  for (let i = 0; i < n; i++) {
    const key = r.u16(at + 8 + 6 * i) * 0x10000 + r.u16(at + 10 + 6 * i);
    if (key <= previous) return false;
    previous = key;
  }
  for (let i = 0; i < n; i++) {
    const p = at + 8 + 6 * i;
    const left = r.u16(p);
    const right = r.u16(p + 2);
    if (left >= numGlyphs || right >= numGlyphs) continue;
    let row = pairs.get(left);
    if (!row) {
      row = new Map();
      pairs.set(left, row);
    }
    const sum = (row.get(right) ?? 0) + r.i16(p + 4);
    row.set(right, Math.max(-0x8000, Math.min(0x7fff, sum)));
  }
  return true;
}

/** Pairs per written subtable, so each one's u16 length cannot wrap. */
const PAIRS_PER_SUBTABLE = 10_000;

/** A version 0 `kern` table of horizontal format 0 subtables, or null when there are no pairs. */
export function writeKern(pairs: KernPairs): Uint8Array | null {
  const flat: [left: number, right: number, value: number][] = [];
  for (const [left, row] of [...pairs].sort((a, b) => a[0] - b[0])) {
    for (const [right, value] of [...row].sort((a, b) => a[0] - b[0])) {
      if (value !== 0) flat.push([left, right, value]);
    }
  }
  if (flat.length === 0) return null;
  const chunks: (typeof flat)[] = [];
  for (let i = 0; i < flat.length; i += PAIRS_PER_SUBTABLE) {
    chunks.push(flat.slice(i, i + PAIRS_PER_SUBTABLE));
  }
  const w = new Writer();
  w.u16(0).u16(chunks.length);
  for (const chunk of chunks) {
    const n = chunk.length;
    let entrySelector = 0;
    while (2 ** (entrySelector + 1) <= n) entrySelector++;
    const searchRange = 6 * 2 ** entrySelector;
    w.u16(0)
      .u16(14 + 6 * n)
      .u16(HORIZONTAL)
      .u16(n)
      .u16(searchRange)
      .u16(entrySelector)
      .u16(6 * n - searchRange);
    for (const [left, right, value] of chunk) w.u16(left).u16(right).i16(value);
  }
  return w.done();
}
