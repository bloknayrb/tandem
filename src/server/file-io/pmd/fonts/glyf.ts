/**
 * `glyf` and `loca`, decoded into Tandem's own glyph model and written again
 * from it (ADR-063 rule 5), so no glyph byte reaches a font rasterizer as it
 * came. Instructions are dropped, reserved flag bits are cleared, bounding
 * boxes are recomputed from the points, and composite glyphs are checked
 * (component ids in range, no cycles, depth at most `MAX_DEPTH`, offsets as
 * x/y values only). A composite's trailing instructions are never read, so
 * WE_HAVE_INSTRUCTIONS is never written.
 */

import { Reader, refuse, Writer } from "./sfnt.js";

export interface Point {
  x: number;
  y: number;
  on: boolean;
}

export interface SimpleGlyph {
  kind: "simple";
  /** Index of each contour's last point, strictly increasing. */
  ends: number[];
  points: Point[];
  overlap: boolean;
}

export interface Component {
  glyph: number;
  dx: number;
  dy: number;
  /** The 2x2 transform as raw F2Dot14 values: [xx, xy, yx, yy]. */
  matrix: [number, number, number, number] | null;
  /** How many matrix values the source wrote: 1 (scale), 2 (x/y scale) or 4. */
  matrixForm: 0 | 1 | 2 | 4;
  /** Flags kept: USE_MY_METRICS, OVERLAP_COMPOUND, (UN)SCALED_COMPONENT_OFFSET. */
  keptFlags: number;
}

export interface CompositeGlyph {
  kind: "composite";
  components: Component[];
}

export type Glyph = { kind: "empty" } | SimpleGlyph | CompositeGlyph;

/** Absolute coordinates beyond this are refused, so every delta fits an i16. */
const COORD_LIMIT = 16383;
const MAX_CONTOURS = 0x7fff;
const MAX_COMPONENTS = 255;
export const MAX_DEPTH = 8;

// Simple-glyph flag bits.
const ON_CURVE = 0x01;
const X_SHORT = 0x02;
const Y_SHORT = 0x04;
const REPEAT = 0x08;
const X_SAME = 0x10;
const Y_SAME = 0x20;
const OVERLAP_SIMPLE = 0x40;

// Composite flag bits.
const ARG_WORDS = 0x0001;
const ARGS_XY = 0x0002;
const HAS_SCALE = 0x0008;
const MORE = 0x0020;
const HAS_XY_SCALE = 0x0040;
const HAS_2X2 = 0x0080;
const USE_MY_METRICS = 0x0200;
const OVERLAP_COMPOUND = 0x0400;
const SCALED_OFFSET = 0x0800;
const UNSCALED_OFFSET = 0x1000;
const COMPONENT_RESERVED = 0xe010;

/** The byte range of each glyph in `glyf`, from `loca`. */
export function readLoca(
  loca: Uint8Array,
  glyfLength: number,
  numGlyphs: number,
  longFormat: boolean,
): number[] {
  const r = new Reader(loca, "loca");
  const size = longFormat ? 4 : 2;
  if (loca.length < (numGlyphs + 1) * size) refuse("loca-length");
  const offsets: number[] = [];
  for (let i = 0; i <= numGlyphs; i++) {
    const at = i * size;
    const off = longFormat ? r.u32(at) : r.u16(at) * 2;
    if (i > 0 && off < offsets[i - 1]) refuse("loca-order", String(i));
    if (off > glyfLength) refuse("loca-range", String(i));
    offsets.push(off);
  }
  return offsets;
}

/** Every glyph of the face, decoded. */
export function readGlyphs(glyf: Uint8Array, offsets: number[], numGlyphs: number): Glyph[] {
  const r = new Reader(glyf, "glyf");
  const glyphs: Glyph[] = [];
  for (let i = 0; i < numGlyphs; i++) {
    const size = offsets[i + 1] - offsets[i];
    glyphs.push(size === 0 ? { kind: "empty" } : readGlyph(r.sub(offsets[i], size), numGlyphs));
  }
  checkComposites(glyphs);
  return glyphs;
}

function readGlyph(r: Reader, numGlyphs: number): Glyph {
  const contours = r.i16(0);
  if (contours >= 0) return readSimple(r, contours);
  if (contours === -1) return readComposite(r, numGlyphs);
  return refuse("glyph-contours", String(contours));
}

function readSimple(r: Reader, contours: number): Glyph {
  if (contours === 0) return { kind: "empty" };
  if (contours > MAX_CONTOURS) refuse("glyph-contours");
  const ends: number[] = [];
  for (let c = 0; c < contours; c++) {
    const end = r.u16(10 + 2 * c);
    if (c > 0 && end <= ends[c - 1]) refuse("glyph-ends");
    ends.push(end);
  }
  const count = ends[contours - 1] + 1;
  const instructionLength = r.u16(10 + 2 * contours);
  let at = 12 + 2 * contours + instructionLength;
  const flags: number[] = [];
  while (flags.length < count) {
    const flag = r.u8(at++);
    let repeat = flag & REPEAT ? r.u8(at++) : 0;
    if (flags.length + 1 + repeat > count) refuse("glyph-flags");
    flags.push(flag);
    while (repeat-- > 0) flags.push(flag);
  }
  const xs = readCoords(r, at, flags, X_SHORT, X_SAME);
  const ys = readCoords(r, xs.end, flags, Y_SHORT, Y_SAME);
  const points = flags.map((f, i) => ({
    x: xs.values[i],
    y: ys.values[i],
    on: (f & ON_CURVE) !== 0,
  }));
  return { kind: "simple", ends, points, overlap: (flags[0] & OVERLAP_SIMPLE) !== 0 };
}

function readCoords(
  r: Reader,
  start: number,
  flags: number[],
  short: number,
  same: number,
): { values: number[]; end: number } {
  let at = start;
  let v = 0;
  const values: number[] = [];
  for (const f of flags) {
    if (f & short) {
      const d = r.u8(at++);
      v += f & same ? d : -d;
    } else if (!(f & same)) {
      v += r.i16(at);
      at += 2;
    }
    if (v < -COORD_LIMIT || v > COORD_LIMIT) refuse("glyph-coordinate");
    values.push(v);
  }
  return { values, end: at };
}

function readComposite(r: Reader, numGlyphs: number): Glyph {
  const components: Component[] = [];
  let at = 10;
  for (;;) {
    if (components.length >= MAX_COMPONENTS) refuse("component-count");
    const flags = r.u16(at);
    const glyph = r.u16(at + 2);
    at += 4;
    if (flags & COMPONENT_RESERVED) refuse("component-flags");
    if (!(flags & ARGS_XY)) refuse("component-point-match");
    if (glyph >= numGlyphs) refuse("component-glyph");
    if (flags & SCALED_OFFSET && flags & UNSCALED_OFFSET) refuse("component-offset-mode");
    const words = (flags & ARG_WORDS) !== 0;
    const dx = words ? r.i16(at) : r.i8(at);
    const dy = words ? r.i16(at + 2) : r.i8(at + 1);
    at += words ? 4 : 2;
    const m = readMatrix(r, at, flags);
    at = m.end;
    components.push({
      glyph,
      dx,
      dy,
      matrix: m.matrix,
      matrixForm: m.form,
      keptFlags: flags & (USE_MY_METRICS | OVERLAP_COMPOUND | SCALED_OFFSET | UNSCALED_OFFSET),
    });
    if (!(flags & MORE)) break;
  }
  return { kind: "composite", components };
}

function readMatrix(
  r: Reader,
  at: number,
  flags: number,
): { matrix: Component["matrix"]; form: Component["matrixForm"]; end: number } {
  const forms = [HAS_SCALE, HAS_XY_SCALE, HAS_2X2].filter((f) => flags & f);
  if (forms.length > 1) refuse("component-scale");
  if (flags & HAS_SCALE) {
    const s = r.i16(at);
    return { matrix: [s, 0, 0, s], form: 1, end: at + 2 };
  }
  if (flags & HAS_XY_SCALE) {
    return { matrix: [r.i16(at), 0, 0, r.i16(at + 2)], form: 2, end: at + 4 };
  }
  if (flags & HAS_2X2) {
    return {
      matrix: [r.i16(at), r.i16(at + 2), r.i16(at + 4), r.i16(at + 6)],
      form: 4,
      end: at + 8,
    };
  }
  return { matrix: null, form: 0, end: at };
}

/** Refuses a cycle or a nesting deeper than `MAX_DEPTH` among composite glyphs. */
function checkComposites(glyphs: Glyph[]): void {
  const depth = new Map<number, number>();
  const visiting = new Set<number>();
  const visit = (g: number): number => {
    const known = depth.get(g);
    if (known !== undefined) return known;
    const glyph = glyphs[g];
    if (glyph.kind !== "composite") return 0;
    if (visiting.has(g)) refuse("component-cycle", String(g));
    visiting.add(g);
    let d = 0;
    for (const c of glyph.components) d = Math.max(d, visit(c.glyph) + 1);
    visiting.delete(g);
    if (d > MAX_DEPTH) refuse("component-depth", String(g));
    depth.set(g, d);
    return d;
  };
  for (let g = 0; g < glyphs.length; g++) visit(g);
}

/** Per-glyph totals for `maxp`, and the bounding boxes for `head`, `hhea` and the glyphs. */
export interface Outline {
  points: number;
  contours: number;
  components: number;
  depth: number;
  box: Box | null;
}

export interface Box {
  xMin: number;
  yMin: number;
  xMax: number;
  yMax: number;
}

/** Points of a glyph with every component placed, for its box and `maxp`. */
export function outlineOf(glyphs: Glyph[], g: number): Outline {
  const pts = flatten(glyphs, g, IDENTITY, 0);
  const glyph = glyphs[g];
  return {
    points: pts.points.length,
    contours: pts.contours,
    components: glyph.kind === "composite" ? glyph.components.length : 0,
    depth: pts.depth,
    box: boxOf(pts.points),
  };
}

type Affine = [number, number, number, number, number, number];
const IDENTITY: Affine = [1, 0, 0, 1, 0, 0];

function flatten(
  glyphs: Glyph[],
  g: number,
  t: Affine,
  level: number,
): { points: { x: number; y: number }[]; contours: number; depth: number } {
  const glyph = glyphs[g];
  if (glyph.kind === "empty") return { points: [], contours: 0, depth: level };
  if (glyph.kind === "simple") {
    return {
      points: glyph.points.map((p) => apply(t, p)),
      contours: glyph.ends.length,
      depth: level,
    };
  }
  const points: { x: number; y: number }[] = [];
  let contours = 0;
  let depth = level + 1;
  for (const c of glyph.components) {
    const inner = flatten(glyphs, c.glyph, compose(t, componentAffine(c)), level + 1);
    points.push(...inner.points);
    contours += inner.contours;
    depth = Math.max(depth, inner.depth);
  }
  return { points, contours, depth };
}

/**
 * A component's transform. Its offset is unscaled unless it says
 * SCALED_COMPONENT_OFFSET (the Microsoft default, which the engine and
 * browsers on Windows follow).
 */
function componentAffine(c: Component): Affine {
  const [a, b, cc, d] = (c.matrix ?? [16384, 0, 0, 16384]).map((v) => v / 16384);
  const scaled = (c.keptFlags & SCALED_OFFSET) !== 0;
  const dx = scaled ? a * c.dx + cc * c.dy : c.dx;
  const dy = scaled ? b * c.dx + d * c.dy : c.dy;
  return [a, b, cc, d, dx, dy];
}

function compose(outer: Affine, inner: Affine): Affine {
  const [a, b, c, d, e, f] = outer;
  const [a2, b2, c2, d2, e2, f2] = inner;
  return [
    a * a2 + c * b2,
    b * a2 + d * b2,
    a * c2 + c * d2,
    b * c2 + d * d2,
    a * e2 + c * f2 + e,
    b * e2 + d * f2 + f,
  ];
}

function apply(t: Affine, p: { x: number; y: number }): { x: number; y: number } {
  return { x: t[0] * p.x + t[2] * p.y + t[4], y: t[1] * p.x + t[3] * p.y + t[5] };
}

function boxOf(points: { x: number; y: number }[]): Box | null {
  if (points.length === 0) return null;
  let xMin = Infinity;
  let yMin = Infinity;
  let xMax = -Infinity;
  let yMax = -Infinity;
  for (const p of points) {
    xMin = Math.min(xMin, p.x);
    yMin = Math.min(yMin, p.y);
    xMax = Math.max(xMax, p.x);
    yMax = Math.max(yMax, p.y);
  }
  const clamp = (v: number) => Math.max(-0x8000, Math.min(0x7fff, v));
  return {
    xMin: clamp(Math.floor(xMin)),
    yMin: clamp(Math.floor(yMin)),
    xMax: clamp(Math.ceil(xMax)),
    yMax: clamp(Math.ceil(yMax)),
  };
}

/** `glyf` and `loca` written from the model; `long` says which `loca` format was used. */
export function writeGlyphs(
  glyphs: Glyph[],
  outlines: Outline[],
): { glyf: Uint8Array; loca: Uint8Array; long: boolean } {
  const w = new Writer();
  const offsets: number[] = [];
  glyphs.forEach((g, i) => {
    offsets.push(w.length);
    writeGlyph(w, g, outlines[i]);
    w.align(4);
  });
  offsets.push(w.length);
  const glyf = w.done();
  const long = glyf.length > 0x1fffe;
  const lw = new Writer();
  for (const off of offsets) {
    if (long) lw.u32(off);
    else lw.u16(off / 2);
  }
  return { glyf, loca: lw.done(), long };
}

function writeGlyph(w: Writer, g: Glyph, outline: Outline): void {
  if (g.kind === "empty" || !outline.box) return;
  const { xMin, yMin, xMax, yMax } = outline.box;
  if (g.kind === "simple") {
    w.i16(g.ends.length).i16(xMin).i16(yMin).i16(xMax).i16(yMax);
    writeSimple(w, g);
  } else {
    w.i16(-1).i16(xMin).i16(yMin).i16(xMax).i16(yMax);
    writeComposite(w, g);
  }
}

function writeSimple(w: Writer, g: SimpleGlyph): void {
  for (const e of g.ends) w.u16(e);
  w.u16(0); // no instructions
  const xs: number[] = [];
  const ys: number[] = [];
  let px = 0;
  let py = 0;
  g.points.forEach((p, i) => {
    const dx = p.x - px;
    const dy = p.y - py;
    px = p.x;
    py = p.y;
    let flag = p.on ? ON_CURVE : 0;
    if (i === 0 && g.overlap) flag |= OVERLAP_SIMPLE;
    flag |= deltaFlag(dx, X_SHORT, X_SAME);
    flag |= deltaFlag(dy, Y_SHORT, Y_SAME);
    w.u8(flag);
    xs.push(dx);
    ys.push(dy);
  });
  for (const d of xs) writeDelta(w, d);
  for (const d of ys) writeDelta(w, d);
}

function deltaFlag(d: number, short: number, same: number): number {
  if (d === 0) return same;
  if (Math.abs(d) < 256) return short | (d > 0 ? same : 0);
  return 0;
}

function writeDelta(w: Writer, d: number): void {
  if (d === 0) return;
  if (Math.abs(d) < 256) w.u8(Math.abs(d));
  else w.i16(d);
}

function writeComposite(w: Writer, g: CompositeGlyph): void {
  g.components.forEach((c, i) => {
    let flags = ARG_WORDS | ARGS_XY | c.keptFlags;
    if (i < g.components.length - 1) flags |= MORE;
    if (c.matrixForm === 1) flags |= HAS_SCALE;
    if (c.matrixForm === 2) flags |= HAS_XY_SCALE;
    if (c.matrixForm === 4) flags |= HAS_2X2;
    w.u16(flags).u16(c.glyph).i16(c.dx).i16(c.dy);
    const m = c.matrix;
    if (m && c.matrixForm === 1) w.i16(m[0]);
    if (m && c.matrixForm === 2) w.i16(m[0]).i16(m[3]);
    if (m && c.matrixForm === 4) w.i16(m[0]).i16(m[1]).i16(m[2]).i16(m[3]);
  });
}
