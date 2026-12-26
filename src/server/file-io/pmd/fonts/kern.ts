/**
 * A legacy `kern` table, read and written again as a GPOS pair-adjustment
 * lookup of Tandem's own, so a face whose kerning lives only in `kern` keeps
 * it once `kern` is dropped (ADR-063 rule 5).
 *
 * Only the OpenType (version 0) form is read, and from it only horizontal
 * format 0 subtables that are neither minimum values nor cross-stream; a
 * later subtable adds to the earlier ones unless it sets the override bit, as
 * HarfBuzz applies them. Apple's version 1 `kern` is dropped without
 * replacement.
 */

import { Reader, refuse, Writer } from "./sfnt.js";

/** First glyph to second glyph to the x-advance adjustment, in font units. */
export type KernPairs = Map<number, Map<number, number>>;

const MAX_PAIRS = 200_000;
const HORIZONTAL = 0x01;
const MINIMUM = 0x02;
const CROSS_STREAM = 0x04;
const OVERRIDE = 0x08;

export function readKern(b: Uint8Array, numGlyphs: number): KernPairs {
  const r = new Reader(b, "kern");
  const pairs: KernPairs = new Map();
  if (r.u16(0) !== 0) return pairs;
  const count = r.u16(2);
  let at = 4;
  let total = 0;
  for (let t = 0; t < count; t++) {
    const length = r.u16(at + 2);
    const coverage = r.u16(at + 4);
    if (length < 6) refuse("kern-length");
    const usable =
      coverage >> 8 === 0 && (coverage & (HORIZONTAL | MINIMUM | CROSS_STREAM)) === HORIZONTAL;
    if (usable) total += readFormat0(r, at + 6, numGlyphs, pairs, (coverage & OVERRIDE) !== 0);
    if (total > MAX_PAIRS) refuse("kern-size");
    at += length;
  }
  return pairs;
}

function readFormat0(
  r: Reader,
  at: number,
  numGlyphs: number,
  pairs: KernPairs,
  override: boolean,
): number {
  const n = r.u16(at);
  for (let i = 0; i < n; i++) {
    const p = at + 8 + 6 * i;
    const left = r.u16(p);
    const right = r.u16(p + 2);
    const value = r.i16(p + 4);
    if (left >= numGlyphs || right >= numGlyphs) refuse("kern-glyph");
    let row = pairs.get(left);
    if (!row) {
      row = new Map();
      pairs.set(left, row);
    }
    const sum = override ? value : (row.get(right) ?? 0) + value;
    row.set(right, Math.max(-0x8000, Math.min(0x7fff, sum)));
  }
  return n;
}

/** PairPos format 1 subtables are split so each stays well under 64 KB of u16 offsets. */
const SUBTABLE_BUDGET = 48_000;

/**
 * A GPOS table holding one `kern` feature for the DFLT and latn scripts,
 * whose one lookup is an Extension (type 9) over PairPos format 1 subtables.
 */
export function kernToGpos(pairs: KernPairs): Uint8Array | null {
  const firsts = [...pairs.keys()]
    .filter((g) => (pairs.get(g)?.size ?? 0) > 0)
    .sort((a, b) => a - b);
  if (firsts.length === 0) return null;
  const chunks: number[][] = [[]];
  let size = 0;
  for (const g of firsts) {
    const cost = 4 + 2 + 4 * (pairs.get(g)?.size ?? 0);
    if (size + cost > SUBTABLE_BUDGET && chunks[chunks.length - 1].length > 0) {
      chunks.push([]);
      size = 0;
    }
    chunks[chunks.length - 1].push(g);
    size += cost;
  }
  return gposWith(chunks.map((c) => pairPos(c, pairs)));
}

function pairPos(firsts: number[], pairs: KernPairs): Uint8Array {
  const n = firsts.length;
  const coverageAt = 10 + 2 * n;
  const coverageLength = 4 + 2 * n;
  const w = new Writer();
  w.u16(1).u16(coverageAt).u16(0x0004).u16(0).u16(n);
  let setAt = coverageAt + coverageLength;
  const sets = firsts.map((g) => {
    const row = [...(pairs.get(g) as Map<number, number>)].sort((a, b) => a[0] - b[0]);
    const off = setAt;
    setAt += 2 + 4 * row.length;
    return { off, row };
  });
  for (const s of sets) w.u16(s.off);
  w.u16(1).u16(n);
  for (const g of firsts) w.u16(g);
  for (const s of sets) {
    w.u16(s.row.length);
    for (const [second, value] of s.row) w.u16(second).i16(value);
  }
  return w.done();
}

function gposWith(subtables: Uint8Array[]): Uint8Array {
  const w = new Writer();
  // Header: version 1.0, then offsets to ScriptList, FeatureList, LookupList.
  const scriptListAt = 10;
  const scriptListLength = 2 + 6 * 2 + 4 + 8;
  const featureListAt = scriptListAt + scriptListLength;
  const featureListLength = 2 + 6 + 4 + 2;
  const lookupListAt = featureListAt + featureListLength;
  w.u32(0x00010000).u16(scriptListAt).u16(featureListAt).u16(lookupListAt);
  // ScriptList: DFLT and latn share one Script table with a default LangSys.
  const scriptAt = 2 + 6 * 2;
  w.u16(2).bytes(tag("DFLT")).u16(scriptAt).bytes(tag("latn")).u16(scriptAt);
  w.u16(4).u16(0); // Script: default LangSys at 4, no others
  w.u16(0).u16(0xffff).u16(1).u16(0); // LangSys: no required feature, feature 0
  // FeatureList: one `kern` feature using lookup 0.
  w.u16(1).bytes(tag("kern")).u16(8);
  w.u16(0).u16(1).u16(0);
  // LookupList: one Extension lookup with one extension subtable per PairPos.
  const n = subtables.length;
  w.u16(1).u16(4);
  const lookupLength = 6 + 2 * n;
  w.u16(9).u16(0).u16(n);
  for (let i = 0; i < n; i++) w.u16(lookupLength + 8 * i);
  let dataAt = lookupLength + 8 * n;
  for (let i = 0; i < n; i++) {
    const extAt = lookupLength + 8 * i;
    w.u16(1)
      .u16(2)
      .u32(dataAt - extAt);
    dataAt += subtables[i].length;
  }
  for (const s of subtables) w.bytes(s);
  return w.done();
}

function tag(s: string): Uint8Array {
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}
