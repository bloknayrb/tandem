/**
 * `cmap`, read from the one subtable a shaper would pick and written again as
 * a format 4 subtable (plus format 12 when a mapping is above U+FFFF), so the
 * face carries no other subtable kind: no format 14 variation sequences, no
 * Macintosh or legacy formats (ADR-063 rule 5).
 *
 * Which subtable is read: the one the shaper reads (read-fonts'
 * `best_subtable`, which harfrust uses, after HarfBuzz, harfbuzz#1918):
 * Windows symbol (3,0) whenever there is one, then Windows full-repertoire
 * (3,10), Unicode full (0,6 / 0,4), Windows BMP (3,1) and Unicode BMP
 * (0,3 to 0,0), each in the first record of a format the shaper takes. A face
 * whose chosen subtable is not format 4 or 12 is refused rather than read
 * from another subtable that maps differently. A symbol face is written
 * back as a symbol (3,0) subtable, so browsers and the engine keep mapping it
 * the same way.
 */

import { Reader, refuse, Writer } from "./sfnt.js";

export interface CharMap {
  symbol: boolean;
  /** Code point to glyph id, sorted by code point; glyph 0 never appears. */
  map: Map<number, number>;
}

/** Variation selectors: a face loses its variation sequences, so these are not mapped. */
function isVariationSelector(cp: number): boolean {
  return (
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef) ||
    (cp >= 0x180b && cp <= 0x180d) ||
    cp === 0x180f
  );
}

interface Record {
  platform: number;
  encoding: number;
  at: number;
  format: number;
}

/** The shaper's order of (platform, encoding) pairs. */
const PREFERENCE: [platform: number, encoding: number][] = [
  [3, 0],
  [3, 10],
  [0, 6],
  [0, 4],
  [3, 1],
  [0, 3],
  [0, 2],
  [0, 1],
  [0, 0],
];
/** Formats read-fonts takes a subtable of; Tandem reads 4 and 12 and refuses the rest. */
const SHAPER_FORMATS = new Set([0, 4, 6, 10, 12, 13]);

export function readCmap(b: Uint8Array, numGlyphs: number): CharMap {
  const r = new Reader(b, "cmap");
  if (r.u16(0) !== 0) refuse("cmap-version");
  const count = r.u16(2);
  const records: Record[] = [];
  for (let i = 0; i < count; i++) {
    const at = r.u32(8 + 8 * i);
    // A record pointing outside the table is skipped, as the shaper skips it.
    if (at + 2 > r.length) continue;
    records.push({ platform: r.u16(4 + 8 * i), encoding: r.u16(6 + 8 * i), at, format: r.u16(at) });
  }
  for (const [platform, encoding] of PREFERENCE) {
    const rec = records.find(
      (x) => x.platform === platform && x.encoding === encoding && SHAPER_FORMATS.has(x.format),
    );
    if (!rec) continue;
    // The subtable the shaper would use; any other would map differently.
    if (rec.format !== 4 && rec.format !== 12) refuse("cmap-format", `format ${rec.format}`);
    const symbol = platform === 3 && encoding === 0;
    const map = readSubtable(r, rec, numGlyphs);
    // A symbol face is written back as a (3,0) format 4, which holds the BMP
    // only; one mapping past it would lose those code points.
    if (symbol && [...map.keys()].some((cp) => cp > 0xffff)) refuse("cmap-symbol-supplementary");
    return { symbol, map };
  }
  return refuse("cmap-none");
}

function readSubtable(r: Reader, rec: Record, numGlyphs: number): Map<number, number> {
  const raw = new Map<number, number>();
  const add = (cp: number, g: number) => {
    if (g === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) || isVariationSelector(cp))
      return;
    if (g >= numGlyphs) refuse("cmap-glyph");
    if (!raw.has(cp)) raw.set(cp, g);
  };
  if (rec.format === 4) readFormat4(r.sub(rec.at, r.u16(rec.at + 2)), add);
  else readFormat12(r, rec.at, add);
  return new Map([...raw.entries()].sort((a, b) => a[0] - b[0]));
}

type Add = (cp: number, g: number) => void;

function readFormat4(r: Reader, add: Add): void {
  const segs = r.u16(6) / 2;
  if (!Number.isInteger(segs) || segs === 0) refuse("cmap4-segments");
  const ends = 14;
  const starts = ends + 2 * segs + 2;
  const deltas = starts + 2 * segs;
  const ranges = deltas + 2 * segs;
  let previousEnd = -1;
  for (let s = 0; s < segs; s++) {
    const end = r.u16(ends + 2 * s);
    const start = r.u16(starts + 2 * s);
    const delta = r.u16(deltas + 2 * s);
    const rangeOffset = r.u16(ranges + 2 * s);
    // Sorted, disjoint segments, as the format requires and a shaper's binary
    // search assumes; it also bounds the loop below to 65,536 code points.
    if (start > end || start <= previousEnd) refuse("cmap4-range");
    previousEnd = end;
    for (let cp = start; cp <= end && cp !== 0xffff; cp++) {
      if (rangeOffset === 0) {
        add(cp, (cp + delta) & 0xffff);
        continue;
      }
      const g = r.u16(ranges + 2 * s + rangeOffset + 2 * (cp - start));
      add(cp, g === 0 ? 0 : (g + delta) & 0xffff);
    }
  }
}

/** More code points than this in a format 12 subtable is refused. */
const MAX_MAPPED = 0x30000;

function readFormat12(r: Reader, at: number, add: Add): void {
  const groups = r.u32(at + 12);
  let mapped = 0;
  let previousEnd = -1;
  for (let i = 0; i < groups; i++) {
    const g = at + 16 + 12 * i;
    const start = r.u32(g);
    const end = r.u32(g + 4);
    const glyph = r.u32(g + 8);
    // Sorted and disjoint, as the format requires.
    if (start > end || end > 0x10ffff || start <= previousEnd) refuse("cmap12-range");
    previousEnd = end;
    mapped += end - start + 1;
    if (mapped > MAX_MAPPED) refuse("cmap12-size");
    for (let cp = start; cp <= end; cp++) add(cp, glyph + (cp - start));
  }
}

export function writeCmap(cm: CharMap): Uint8Array {
  const bmp = [...cm.map].filter(([cp]) => cp <= 0xffff);
  const full = cm.symbol ? [] : [...cm.map];
  const needs12 = full.some(([cp]) => cp > 0xffff);
  // Format 4 is written as runs (idDelta only), so mappings with too many
  // runs do not fit its u16 length; a Unicode face then gets format 12 alone,
  // which the shaper reads first anyway.
  const f4 = cm.symbol || !tooManyRuns(bmp) ? format4(bmp) : null;
  const f12 = needs12 || !f4 ? format12(full) : null;
  const subtables: [encoding: number, bytes: Uint8Array][] = [];
  if (f4) subtables.push([cm.symbol ? 0 : 1, f4]);
  if (f12) subtables.push([10, f12]);
  const w = new Writer();
  w.u16(0).u16(subtables.length);
  let at = 4 + 8 * subtables.length;
  for (const [encoding, bytes] of subtables) {
    w.u16(3).u16(encoding).u32(at);
    at += bytes.length;
  }
  for (const [, bytes] of subtables) w.bytes(bytes);
  return w.done();
}

/**
 * Format 4 with one segment per run of consecutive code points whose glyphs
 * are also consecutive (idDelta only), plus the closing 0xFFFF segment.
 */
function runsOf(pairs: [number, number][]): { start: number; end: number; delta: number }[] {
  const segs: { start: number; end: number; delta: number }[] = [];
  for (const [cp, g] of pairs) {
    if (cp === 0xffff) continue;
    const last = segs[segs.length - 1];
    const delta = (g - cp) & 0xffff;
    if (last && last.end === cp - 1 && last.delta === delta) last.end = cp;
    else segs.push({ start: cp, end: cp, delta });
  }
  segs.push({ start: 0xffff, end: 0xffff, delta: 1 });
  return segs;
}

function tooManyRuns(pairs: [number, number][]): boolean {
  return 16 + 8 * runsOf(pairs).length > 0xffff;
}

function format4(pairs: [number, number][]): Uint8Array {
  const segs = runsOf(pairs);
  const n = segs.length;
  if (16 + 8 * n > 0xffff) refuse("cmap4-too-large");
  let entrySelector = 0;
  while (2 ** (entrySelector + 1) <= n) entrySelector++;
  const searchRange = 2 * 2 ** entrySelector;
  const w = new Writer();
  w.u16(4)
    .u16(16 + 8 * n)
    .u16(0)
    .u16(2 * n)
    .u16(searchRange)
    .u16(entrySelector)
    .u16(2 * n - searchRange);
  for (const s of segs) w.u16(s.end);
  w.u16(0);
  for (const s of segs) w.u16(s.start);
  for (const s of segs) w.u16(s.delta);
  for (const _ of segs) w.u16(0);
  return w.done();
}

function format12(pairs: [number, number][]): Uint8Array {
  const groups: { start: number; end: number; glyph: number }[] = [];
  for (const [cp, g] of pairs) {
    const last = groups[groups.length - 1];
    if (last && last.end === cp - 1 && last.glyph + (cp - last.start) === g) last.end = cp;
    else groups.push({ start: cp, end: cp, glyph: g });
  }
  const w = new Writer();
  w.u16(12)
    .u16(0)
    .u32(16 + 12 * groups.length)
    .u32(0)
    .u32(groups.length);
  for (const g of groups) w.u32(g.start).u32(g.end).u32(g.glyph);
  return w.done();
}

/** The first and last BMP code points mapped, for `OS/2`. */
export function charRange(cm: CharMap): { first: number; last: number } {
  const cps = [...cm.map.keys()];
  if (cps.length === 0) return { first: 0, last: 0 };
  return { first: Math.min(cps[0], 0xffff), last: Math.min(cps[cps.length - 1], 0xffff) };
}
