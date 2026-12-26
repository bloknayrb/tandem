/**
 * The fixed-format tables of a rebuilt face (`head`, `hhea`, `maxp`, `OS/2`,
 * `post`, `hmtx`, `name`), each read field by field from the original face
 * and written by Tandem at its exact length, with every value derived from
 * the glyphs recomputed rather than trusted (ADR-063 rule 5).
 */

import type { Box, Outline } from "./glyf.js";
import { Reader, refuse, Writer } from "./sfnt.js";

export interface Head {
  fontRevision: number;
  flags: number;
  unitsPerEm: number;
  macStyle: number;
  lowestRecPPEM: number;
  longLoca: boolean;
}

/** `head` flags kept: baseline at y=0 and left sidebearing at x=0. The rest are hinting. */
const HEAD_FLAGS_KEPT = 0x0003;
const MAC_STYLE_KEPT = 0x007f;

export function readHead(b: Uint8Array): Head {
  const r = new Reader(b, "head");
  if (b.length < 54) refuse("head-length");
  if (r.u32(0) !== 0x00010000) refuse("head-version");
  if (r.u32(12) !== 0x5f0f3cf5) refuse("head-magic");
  const unitsPerEm = r.u16(18);
  if (unitsPerEm < 16 || unitsPerEm > 16384) refuse("units-per-em", String(unitsPerEm));
  const locFormat = r.i16(50);
  if (locFormat !== 0 && locFormat !== 1) refuse("loca-format");
  if (r.i16(52) !== 0) refuse("glyph-data-format");
  return {
    fontRevision: r.u32(4),
    flags: r.u16(16),
    unitsPerEm,
    macStyle: r.u16(44),
    lowestRecPPEM: r.u16(46),
    longLoca: locFormat === 1,
  };
}

export function writeHead(h: Head, box: Box, longLoca: boolean): Uint8Array {
  const w = new Writer();
  w.u32(0x00010000).u32(h.fontRevision).u32(0).u32(0x5f0f3cf5);
  w.u16(h.flags & HEAD_FLAGS_KEPT).u16(h.unitsPerEm);
  w.u32(0).u32(0).u32(0).u32(0); // created, modified: zero, so a rebuild is reproducible
  w.i16(box.xMin).i16(box.yMin).i16(box.xMax).i16(box.yMax);
  w.u16(h.macStyle & MAC_STYLE_KEPT).u16(Math.min(h.lowestRecPPEM, 255));
  w.i16(2)
    .i16(longLoca ? 1 : 0)
    .i16(0);
  return w.done();
}

export interface Hhea {
  ascender: number;
  descender: number;
  lineGap: number;
  caretSlopeRise: number;
  caretSlopeRun: number;
  caretOffset: number;
  numberOfHMetrics: number;
}

export function readHhea(b: Uint8Array, numGlyphs: number): Hhea {
  const r = new Reader(b, "hhea");
  if (b.length < 36) refuse("hhea-length");
  if (r.u32(0) !== 0x00010000) refuse("hhea-version");
  if (r.i16(32) !== 0) refuse("metric-data-format");
  const numberOfHMetrics = r.u16(34);
  if (numberOfHMetrics < 1 || numberOfHMetrics > numGlyphs) refuse("hmetrics-count");
  let caretSlopeRise = r.i16(18);
  let caretSlopeRun = r.i16(20);
  if (caretSlopeRise === 0 && caretSlopeRun === 0) caretSlopeRise = 1;
  if (caretSlopeRun === -0x8000) caretSlopeRun = 0;
  return {
    ascender: r.i16(4),
    descender: r.i16(6),
    lineGap: r.i16(8),
    caretSlopeRise,
    caretSlopeRun,
    caretOffset: r.i16(22),
    numberOfHMetrics,
  };
}

export interface Metric {
  advance: number;
  lsb: number;
}

export function readHmtx(b: Uint8Array, numGlyphs: number, numberOfHMetrics: number): Metric[] {
  const r = new Reader(b, "hmtx");
  const need = 4 * numberOfHMetrics + 2 * (numGlyphs - numberOfHMetrics);
  if (b.length < need) refuse("hmtx-length");
  const out: Metric[] = [];
  for (let g = 0; g < numGlyphs; g++) {
    if (g < numberOfHMetrics) out.push({ advance: r.u16(4 * g), lsb: r.i16(4 * g + 2) });
    else {
      const lsb = r.i16(4 * numberOfHMetrics + 2 * (g - numberOfHMetrics));
      out.push({ advance: out[numberOfHMetrics - 1].advance, lsb });
    }
  }
  return out;
}

export function writeHmtx(metrics: Metric[], numberOfHMetrics: number): Uint8Array {
  const w = new Writer();
  metrics.forEach((m, g) => {
    if (g < numberOfHMetrics) w.u16(m.advance).i16(m.lsb);
    else w.i16(m.lsb);
  });
  return w.done();
}

export function writeHhea(h: Hhea, metrics: Metric[], outlines: Outline[]): Uint8Array {
  let advanceMax = 0;
  let minLsb = 0x7fff;
  let minRsb = 0x7fff;
  let maxExtent = -0x8000;
  metrics.forEach((m, g) => {
    advanceMax = Math.max(advanceMax, m.advance);
    const box = outlines[g].box;
    if (!box) return;
    const width = box.xMax - box.xMin;
    minLsb = Math.min(minLsb, m.lsb);
    minRsb = Math.min(minRsb, m.advance - m.lsb - width);
    maxExtent = Math.max(maxExtent, m.lsb + width);
  });
  const clamp = (v: number) => Math.max(-0x8000, Math.min(0x7fff, v));
  const w = new Writer();
  w.u32(0x00010000).i16(h.ascender).i16(h.descender).i16(h.lineGap);
  w.u16(advanceMax)
    .i16(minLsb === 0x7fff ? 0 : minLsb)
    .i16(minRsb === 0x7fff ? 0 : clamp(minRsb));
  w.i16(maxExtent === -0x8000 ? 0 : clamp(maxExtent));
  w.i16(h.caretSlopeRise).i16(h.caretSlopeRun).i16(h.caretOffset);
  w.i16(0).i16(0).i16(0).i16(0).i16(0).u16(h.numberOfHMetrics);
  return w.done();
}

/** `maxp` version 0.5 is CFF; only 1.0 (TrueType) is read. */
export function readNumGlyphs(b: Uint8Array): number {
  const r = new Reader(b, "maxp");
  if (r.u32(0) !== 0x00010000) refuse("maxp-version");
  if (b.length < 32) refuse("maxp-length");
  const n = r.u16(4);
  if (n === 0) refuse("no-glyphs");
  return n;
}

/** `maxp` 1.0 with every glyph total recomputed and every hinting limit zero. */
export function writeMaxp(
  numGlyphs: number,
  outlines: Outline[],
  glyphKinds: string[],
): Uint8Array {
  let points = 0;
  let contours = 0;
  let compositePoints = 0;
  let compositeContours = 0;
  let components = 0;
  let depth = 0;
  outlines.forEach((o, g) => {
    // A composite that places no points is written as an empty glyph, so
    // it counts as one.
    if (glyphKinds[g] === "composite" && o.box) {
      compositePoints = Math.max(compositePoints, o.points);
      compositeContours = Math.max(compositeContours, o.contours);
      components = Math.max(components, o.components);
      depth = Math.max(depth, o.depth);
    } else {
      points = Math.max(points, o.points);
      contours = Math.max(contours, o.contours);
    }
  });
  const w = new Writer();
  w.u32(0x00010000).u16(numGlyphs).u16(points).u16(contours);
  w.u16(compositePoints).u16(compositeContours);
  w.u16(1).u16(0).u16(0).u16(0).u16(0).u16(0).u16(0); // zones 1, no hinting
  w.u16(components).u16(depth);
  return w.done();
}

/** The length of an `OS/2` table of each version. A short version-0 table is refused. */
const OS2_LENGTH = [78, 86, 96, 96, 96, 100];
const FS_SELECTION_KEPT = 0x03ff;
/** The embedding-permission bits 1-3, 8 and 9; the rest are reserved. */
const FS_TYPE_KEPT = 0x030e;

/**
 * `OS/2` copied field by field at its version's exact length. Every field is a
 * plain integer, so the copy is the same bytes as a field-by-field re-encode;
 * the fields checked or recomputed are the weight and width classes, the
 * reserved `fsType` and `fsSelection` bits, the vendor id (printable ASCII or
 * spaces), the first and last character indices (from the rebuilt `cmap`),
 * and, where the version has them, the default and break characters (glyph 0
 * and the space) and the optical size range (unset).
 */
export function writeOs2(b: Uint8Array, firstChar: number, lastChar: number): Uint8Array {
  const r = new Reader(b, "OS/2");
  const version = r.u16(0);
  if (version > 5) refuse("os2-version", String(version));
  const length = OS2_LENGTH[version];
  if (b.length < length) refuse("os2-length");
  const out = r.slice(0, length).slice();
  const v = new DataView(out.buffer);
  v.setUint16(4, clampInt(v.getUint16(4), 1, 1000));
  v.setUint16(6, clampInt(v.getUint16(6), 1, 9));
  v.setUint16(8, v.getUint16(8) & FS_TYPE_KEPT);
  for (let i = 58; i < 62; i++) if (out[i] < 0x20 || out[i] > 0x7e) out[i] = 0x20;
  v.setUint16(62, v.getUint16(62) & FS_SELECTION_KEPT);
  v.setUint16(64, firstChar);
  v.setUint16(66, lastChar);
  if (version >= 2) {
    v.setUint16(90, 0);
    v.setUint16(92, 0x20);
  }
  if (version >= 5) {
    v.setUint16(96, 0);
    v.setUint16(98, 0xffff);
  }
  return out;
}

function clampInt(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/** `post` format 3: no glyph names, only the four values layout reads. */
export function writePost(b: Uint8Array): Uint8Array {
  const r = new Reader(b, "post");
  if (b.length < 32) refuse("post-length");
  const w = new Writer();
  w.u32(0x00030000).i32(r.i32(4)).i16(r.i16(8)).i16(r.i16(10));
  w.u32(r.u32(12) === 0 ? 0 : 1)
    .u32(0)
    .u32(0)
    .u32(0)
    .u32(0);
  return w.done();
}

/** A generated family name: lower-case letters, digits and hyphens only. */
export const FAMILY_NAME = /^[a-z0-9-]{1,63}$/;

/** `name` written by Tandem: family, subfamily, full and PostScript names, all the family. */
export function writeName(family: string): Uint8Array {
  if (!FAMILY_NAME.test(family)) refuse("family-name");
  const records: [number, string][] = [
    [1, family],
    [2, "Regular"],
    [4, family],
    [6, family],
  ];
  const strings = records.map(([, s]) => utf16be(s));
  const w = new Writer();
  w.u16(0)
    .u16(records.length)
    .u16(6 + 12 * records.length);
  let offset = 0;
  records.forEach(([id], i) => {
    w.u16(3).u16(1).u16(0x0409).u16(id).u16(strings[i].length).u16(offset);
    offset += strings[i].length;
  });
  for (const s of strings) w.bytes(s);
  return w.done();
}

function utf16be(s: string): Uint8Array {
  const out = new Uint8Array(s.length * 2);
  for (let i = 0; i < s.length; i++) {
    out[2 * i] = s.charCodeAt(i) >> 8;
    out[2 * i + 1] = s.charCodeAt(i) & 0xff;
  }
  return out;
}
