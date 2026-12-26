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

export interface SimpleGlyph {
  kind: "simple";
  /** The source header's xMin, which with the glyph's hmtx lsb places the outline. */
  xMin: number;
  /** Index of each contour's last point, strictly increasing. */
  ends: number[];
  xs: Int16Array;
  ys: Int16Array;
  /** 1 where the point is on the curve. */
  on: Uint8Array;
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
  /**
   * Flags kept: USE_MY_METRICS, OVERLAP_COMPOUND and exactly one of
   * SCALED_ / UNSCALED_COMPONENT_OFFSET (UNSCALED when the source set
   * neither), so every rasterizer places the component where its box says.
   */
  keptFlags: number;
}

export interface CompositeGlyph {
  kind: "composite";
  /** The source header's xMin, as for a simple glyph. */
  xMin: number;
  components: Component[];
}

export type Glyph = { kind: "empty" } | SimpleGlyph | CompositeGlyph;

/** Absolute coordinates beyond this are refused, so every delta fits an i16. */
const COORD_LIMIT = 16383;
const MAX_CONTOURS = 0x7fff;
const MAX_COMPONENTS = 255;
const MAX_DEPTH = 8;
/**
 * Points stored across a face's simple glyphs. A REPEAT flag makes a point
 * cost a fraction of a byte, so the 2 MB face cap alone does not bound them.
 * The most measured in a face under 2 MB (FreeSerif Bold) is about 208,000.
 */
const MAX_FACE_POINTS = 1_500_000;
/**
 * Points placed across every glyph with its components expanded, which is
 * the work of computing the boxes. A composite reuses its components' points,
 * so this can exceed `MAX_FACE_POINTS` by the composites' share, never by the
 * fan-out of a crafted nesting.
 */
const MAX_PLACED_POINTS = 3_000_000;
/** `maxp` stores per-glyph point and contour totals as 16-bit values. */
const MAX_GLYPH_TOTAL = 0xffff;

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
  const budget = { points: 0 };
  for (let i = 0; i < numGlyphs; i++) {
    const size = offsets[i + 1] - offsets[i];
    glyphs.push(
      size === 0 ? { kind: "empty" } : readGlyph(r.sub(offsets[i], size), numGlyphs, budget),
    );
  }
  checkComposites(glyphs);
  return glyphs;
}

function readGlyph(r: Reader, numGlyphs: number, budget: { points: number }): Glyph {
  const contours = r.i16(0);
  if (contours >= 0) return readSimple(r, contours, budget);
  if (contours === -1) return readComposite(r, numGlyphs);
  return refuse("glyph-contours", String(contours));
}

function readSimple(r: Reader, contours: number, budget: { points: number }): Glyph {
  if (contours === 0) return { kind: "empty" };
  if (contours > MAX_CONTOURS) refuse("glyph-contours");
  const ends: number[] = [];
  for (let c = 0; c < contours; c++) {
    const end = r.u16(10 + 2 * c);
    if (c > 0 && end <= ends[c - 1]) refuse("glyph-ends");
    ends.push(end);
  }
  const count = ends[contours - 1] + 1;
  budget.points += count;
  if (budget.points > MAX_FACE_POINTS) refuse("face-points");
  const instructionLength = r.u16(10 + 2 * contours);
  let at = 12 + 2 * contours + instructionLength;
  const flags = new Uint8Array(count);
  let n = 0;
  while (n < count) {
    const flag = r.u8(at++);
    const repeat = flag & REPEAT ? r.u8(at++) : 0;
    if (n + 1 + repeat > count) refuse("glyph-flags");
    flags.fill(flag, n, n + 1 + repeat);
    n += 1 + repeat;
  }
  const xs = readCoords(r, at, flags, X_SHORT, X_SAME);
  const ys = readCoords(r, xs.end, flags, Y_SHORT, Y_SAME);
  const on = flags.map((f) => f & ON_CURVE);
  return {
    kind: "simple",
    xMin: r.i16(2),
    ends,
    xs: xs.values,
    ys: ys.values,
    on,
    overlap: (flags[0] & OVERLAP_SIMPLE) !== 0,
  };
}

function readCoords(
  r: Reader,
  start: number,
  flags: Uint8Array,
  short: number,
  same: number,
): { values: Int16Array; end: number } {
  let at = start;
  let v = 0;
  const values = new Int16Array(flags.length);
  for (let i = 0; i < flags.length; i++) {
    const f = flags[i];
    if (f & short) {
      const d = r.u8(at++);
      v += f & same ? d : -d;
    } else if (!(f & same)) {
      v += r.i16(at);
      at += 2;
    }
    if (v < -COORD_LIMIT || v > COORD_LIMIT) refuse("glyph-coordinate");
    values[i] = v;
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
    checkComponent(flags, glyph, numGlyphs);
    const words = (flags & ARG_WORDS) !== 0;
    const dx = words ? r.i16(at) : r.i8(at);
    const dy = words ? r.i16(at + 2) : r.i8(at + 1);
    at += words ? 4 : 2;
    const m = readMatrix(r, at, flags);
    at = m.end;
    // FreeType scales a SCALED offset by each axis's length, never its sign or
    // rotation, so the box below matches it only for a positive scale.
    if (flags & SCALED_OFFSET && m.matrix && !positiveScale(m.matrix))
      refuse("component-scaled-offset");
    components.push({
      glyph,
      dx,
      dy,
      matrix: m.matrix,
      matrixForm: m.form,
      keptFlags:
        (flags & (USE_MY_METRICS | OVERLAP_COMPOUND | SCALED_OFFSET | UNSCALED_OFFSET)) |
        (flags & SCALED_OFFSET ? 0 : UNSCALED_OFFSET),
    });
    if (!(flags & MORE)) break;
  }
  return { kind: "composite", xMin: r.i16(2), components };
}

function checkComponent(flags: number, glyph: number, numGlyphs: number): void {
  if (flags & COMPONENT_RESERVED) refuse("component-flags");
  if (!(flags & ARGS_XY)) refuse("component-point-match");
  if (glyph >= numGlyphs) refuse("component-glyph");
  if (flags & SCALED_OFFSET && flags & UNSCALED_OFFSET) refuse("component-offset-mode");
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

/**
 * Refuses a cycle or a nesting deeper than `MAX_DEPTH` among composite glyphs.
 * Each composite's height (1 + its tallest component's) is computed once, so
 * a chain is measured whichever way its ids run; the stack is also refused on
 * the way down, so a long chain costs `MAX_DEPTH` frames, never its length.
 */
function checkComposites(glyphs: Glyph[]): void {
  const height = new Map<number, number>();
  const visiting = new Set<number>();
  const visit = (g: number): number => {
    const glyph = glyphs[g];
    if (glyph.kind !== "composite") return 0;
    const known = height.get(g);
    if (known !== undefined) return known;
    if (visiting.has(g)) refuse("component-cycle", String(g));
    if (visiting.size >= MAX_DEPTH) refuse("component-depth", String(g));
    visiting.add(g);
    let h = 0;
    for (const c of glyph.components) h = Math.max(h, visit(c.glyph));
    visiting.delete(g);
    if (h + 1 > MAX_DEPTH) refuse("component-depth", String(g));
    height.set(g, h + 1);
    return h + 1;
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

interface Totals {
  points: number;
  contours: number;
  depth: number;
  /** Components visited to place the glyph's points, at every level. */
  visits: number;
}

/**
 * Every glyph's outline totals and box. The totals are summed bottom-up with
 * each glyph's computed once, so they cost one pass over the components; the
 * boxes walk each glyph's placed points and components, and both counts are
 * bounded by `MAX_PLACED_POINTS` before any box is computed. Called after
 * `readGlyphs`, whose `checkComposites` bounds the recursion.
 */
export function outlinesOf(glyphs: Glyph[]): Outline[] {
  const memo = new Map<number, Totals>();
  const totals = (g: number): Totals => {
    const known = memo.get(g);
    if (known) return known;
    const glyph = glyphs[g];
    let t: Totals = { points: 0, contours: 0, depth: 0, visits: 0 };
    if (glyph.kind === "simple")
      t = { points: glyph.xs.length, contours: glyph.ends.length, depth: 0, visits: 0 };
    if (glyph.kind === "composite") {
      for (const c of glyph.components) {
        const inner = totals(c.glyph);
        t.points += inner.points;
        t.contours += inner.contours;
        t.depth = Math.max(t.depth, inner.depth);
        t.visits += 1 + inner.visits;
      }
      // A composite that places no points is written as an empty glyph, so
      // it adds no depth to a composite that uses it.
      t.depth = t.points === 0 ? 0 : t.depth + 1;
    }
    if (t.points > MAX_GLYPH_TOTAL || t.contours > MAX_GLYPH_TOTAL)
      refuse("glyph-totals", String(g));
    memo.set(g, t);
    return t;
  };
  let placed = 0;
  let visits = 0;
  for (let g = 0; g < glyphs.length; g++) {
    placed += totals(g).points;
    visits += totals(g).visits;
  }
  if (placed > MAX_PLACED_POINTS) refuse("placed-points");
  // Components that place no point still cost a visit each.
  if (visits > MAX_PLACED_POINTS) refuse("placed-components");
  return glyphs.map((glyph, g) => {
    const t = totals(g);
    const acc = { xMin: Infinity, yMin: Infinity, xMax: -Infinity, yMax: -Infinity };
    if (t.points > 0) place(glyphs, g, IDENTITY, acc);
    return {
      points: t.points,
      contours: t.contours,
      components: glyph.kind === "composite" ? glyph.components.length : 0,
      depth: t.depth,
      box: t.points === 0 ? null : boxOf(acc, g),
    };
  });
}

type Affine = [number, number, number, number, number, number];
const IDENTITY: Affine = [1, 0, 0, 1, 0, 0];

/** Widens `acc` by every point of glyph `g` placed by `t`; builds no arrays. */
function place(glyphs: Glyph[], g: number, t: Affine, acc: Box): void {
  const glyph = glyphs[g];
  if (glyph.kind === "simple") {
    const [a, b, c, d, e, f] = t;
    for (let i = 0; i < glyph.xs.length; i++) {
      const px = glyph.xs[i];
      const py = glyph.ys[i];
      const x = a * px + c * py + e;
      const y = b * px + d * py + f;
      if (x < acc.xMin) acc.xMin = x;
      if (x > acc.xMax) acc.xMax = x;
      if (y < acc.yMin) acc.yMin = y;
      if (y > acc.yMax) acc.yMax = y;
    }
  } else if (glyph.kind === "composite") {
    for (const c of glyph.components) place(glyphs, c.glyph, compose(t, componentAffine(c)), acc);
  }
}

function positiveScale([a, b, c, d]: readonly number[]): boolean {
  return b === 0 && c === 0 && a > 0 && d > 0;
}

/**
 * A component's transform. Its offset is scaled only under
 * SCALED_COMPONENT_OFFSET; `readComposite` writes UNSCALED explicitly
 * otherwise, and refuses a SCALED one whose matrix is not a positive scale,
 * so the box and every rasterizer agree.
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

/**
 * The integer box around the placed points. A composite can place points
 * beyond any simple glyph's limit, and a box clamped to fit would not contain
 * its outline, so such a glyph is refused.
 */
function boxOf(acc: Box, g: number): Box {
  const box = {
    xMin: Math.floor(acc.xMin),
    yMin: Math.floor(acc.yMin),
    xMax: Math.ceil(acc.xMax),
    yMax: Math.ceil(acc.yMax),
  };
  const out = (v: number) => v < -COORD_LIMIT || v > COORD_LIMIT;
  if (out(box.xMin) || out(box.yMin) || out(box.xMax) || out(box.yMax))
    refuse("glyph-extent", String(g));
  return box;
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
  const count = g.xs.length;
  const flags = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    const dx = g.xs[i] - (i > 0 ? g.xs[i - 1] : 0);
    const dy = g.ys[i] - (i > 0 ? g.ys[i - 1] : 0);
    let flag = g.on[i] ? ON_CURVE : 0;
    if (i === 0 && g.overlap) flag |= OVERLAP_SIMPLE;
    flags[i] = flag | deltaFlag(dx, X_SHORT, X_SAME) | deltaFlag(dy, Y_SHORT, Y_SAME);
  }
  writeFlags(w, flags);
  for (let i = 0; i < count; i++) writeDelta(w, g.xs[i] - (i > 0 ? g.xs[i - 1] : 0));
  for (let i = 0; i < count; i++) writeDelta(w, g.ys[i] - (i > 0 ? g.ys[i - 1] : 0));
}

/** Flags with runs of three or more written as one flag and a REPEAT count. */
function writeFlags(w: Writer, flags: Uint8Array): void {
  let i = 0;
  while (i < flags.length) {
    let run = 1;
    while (run < 256 && i + run < flags.length && flags[i + run] === flags[i]) run++;
    if (run >= 3) {
      w.u8(flags[i] | REPEAT).u8(run - 1);
    } else {
      run = 1;
      w.u8(flags[i]);
    }
    i += run;
  }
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
