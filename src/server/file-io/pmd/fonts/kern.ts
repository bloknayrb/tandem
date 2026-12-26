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
 * `kern` is optional, so a fault in it drops the table and never refuses the
 * face: a pair naming a glyph past the face's count is skipped, as the
 * shaper's lookup never matches it, and any other fault drops every pair.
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
    const coverage = r.u16(at + 4);
    const format = coverage >> 8;
    // A format 0 subtable's real length follows from its pair count; the
    // stored u16 length wraps once a subtable holds more than about 10,900
    // pairs, which fonts in the wild do.
    const length = format === 0 ? 14 + 6 * r.u16(at + 6) : r.u16(at + 2);
    if (length < 6) return new Map();
    if (format === 0 && (coverage & (HORIZONTAL | CROSS_STREAM)) === HORIZONTAL) {
      total += readFormat0(r, at + 6, numGlyphs, pairs);
      if (total > MAX_PAIRS) return new Map();
    }
    at += length;
  }
  return pairs;
}

function readFormat0(r: Reader, at: number, numGlyphs: number, pairs: KernPairs): number {
  const n = r.u16(at);
  r.slice(at + 8, 6 * n); // every pair in bounds before any is read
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
  return n;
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
