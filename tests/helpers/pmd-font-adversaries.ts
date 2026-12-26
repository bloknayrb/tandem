/**
 * Crafted TrueType faces built to cost the font rebuild time, memory or stack,
 * or to make it write a box that does not hold its outline (ADR-063 rule 5).
 * Byte mutation of real faces never builds these shapes, so they are listed
 * by hand, each with the refusal it must meet. Shared by
 * `tests/server/pmd-font-adversaries.test.ts`.
 */
import { Writer, writeFace } from "../../src/server/file-io/pmd/fonts/sfnt.js";

interface Ref {
  glyph: number;
  dx?: number;
  /** A 2x2 matrix as F2Dot14 values. */
  matrix?: [number, number, number, number];
  /** Extra component flags, such as SCALED_COMPONENT_OFFSET (0x0800). */
  flags?: number;
}

/** A minimal face around `glyphs` (raw glyph bytes, empty for an empty glyph). */
function face(
  glyphs: Uint8Array[],
  extra: { cmap?: Uint8Array; kern?: Uint8Array; lsbs?: number[] } = {},
) {
  const n = glyphs.length;
  const glyf = new Writer();
  const offsets: number[] = [];
  for (const g of glyphs) {
    offsets.push(glyf.length);
    glyf.bytes(g).align(4);
  }
  offsets.push(glyf.length);
  const loca = new Writer();
  for (const o of offsets) loca.u32(o);
  const head = new Writer();
  head.u32(0x10000).u32(0x10000).u32(0).u32(0x5f0f3cf5).u16(3).u16(1000);
  head.u32(0).u32(0).u32(0).u32(0).i16(0).i16(0).i16(0).i16(0);
  head.u16(0).u16(8).i16(2).i16(1).i16(0);
  const hhea = new Writer();
  hhea.u32(0x10000).i16(800).i16(-200).i16(0).u16(1000);
  for (let i = 0; i < 11; i++) hhea.i16(i < 3 ? 0 : i === 3 ? 1 : 0);
  hhea.u16(1);
  const maxp = new Writer();
  maxp.u32(0x10000).u16(n);
  for (let i = 0; i < 13; i++) maxp.u16(0);
  const os2 = new Writer();
  for (let i = 0; i < 39; i++) os2.u16(0);
  const post = new Writer();
  post.u32(0x30000);
  for (let i = 0; i < 7; i++) post.u32(0);
  const hmtx = new Writer();
  hmtx.u16(500).i16(extra.lsbs?.[0] ?? 0);
  for (let i = 1; i < n; i++) hmtx.i16(extra.lsbs?.[i] ?? 0);
  const tables = new Map<string, Uint8Array>([
    ["head", head.done()],
    ["hhea", hhea.done()],
    ["maxp", maxp.done()],
    ["OS/2", os2.done()],
    ["post", post.done()],
    ["cmap", extra.cmap ?? cmapFormat4([[0x41, 0x41, 0xffc0]])],
    ["hmtx", hmtx.done()],
    ["loca", loca.done()],
    ["glyf", glyf.done()],
  ]);
  if (extra.kern) tables.set("kern", extra.kern);
  return writeFace(tables);
}

/** A one-point simple glyph. */
function point(x = 0, y = 0): Uint8Array {
  const w = new Writer();
  w.i16(1).i16(0).i16(0).i16(0).i16(0).u16(0).u16(0).u8(0x01).i16(x).i16(y);
  return w.done();
}

/** A simple glyph of `count` points, all at the origin, in one byte per 256. */
function repeatFlood(count: number): Uint8Array {
  const w = new Writer();
  w.i16(1)
    .i16(0)
    .i16(0)
    .i16(0)
    .i16(0)
    .u16(count - 1)
    .u16(0);
  for (let left = count; left > 0; left -= 256) {
    w.u8(0x01 | 0x08 | 0x10 | 0x20).u8(Math.min(256, left) - 1);
  }
  return w.done();
}

function composite(refs: Ref[]): Uint8Array {
  const w = new Writer();
  w.i16(-1).i16(0).i16(0).i16(0).i16(0);
  refs.forEach((r, i) => {
    const flags =
      0x0001 |
      0x0002 |
      (i < refs.length - 1 ? 0x0020 : 0) |
      (r.matrix ? 0x0080 : 0) |
      (r.flags ?? 0);
    w.u16(flags)
      .u16(r.glyph)
      .i16(r.dx ?? 0)
      .i16(0);
    if (r.matrix) for (const v of r.matrix) w.i16(v);
  });
  return w.done();
}

/** A (3,1) format 4 subtable from [start, end, delta] segments, in the order given. */
function cmapFormat4(segments: [number, number, number][]): Uint8Array {
  const segs = [...segments, [0xffff, 0xffff, 1] as [number, number, number]];
  const w = new Writer();
  w.u16(0).u16(1).u16(3).u16(1).u32(12);
  w.u16(4)
    .u16(16 + 8 * segs.length)
    .u16(0)
    .u16(2 * segs.length)
    .u16(2)
    .u16(0)
    .u16(0);
  for (const s of segs) w.u16(s[1]);
  w.u16(0);
  for (const s of segs) w.u16(s[0]);
  for (const s of segs) w.u16(s[2] & 0xffff);
  for (const _ of segs) w.u16(0);
  return w.done();
}

/** A (3,10) format 12 subtable claiming `groups` groups it does not hold. */
function cmapFormat12Claiming(groups: number): Uint8Array {
  const w = new Writer();
  w.u16(0).u16(1).u16(3).u16(10).u32(12);
  w.u16(12).u16(0).u32(28).u32(0).u32(groups);
  w.u32(0x41).u32(0x41).u32(1);
  return w.done();
}

/** A version 0 `kern` table of `count` empty format 0 subtables. */
function emptyKernSubtables(count: number): Uint8Array {
  const w = new Writer();
  w.u16(0).u16(count);
  for (let i = 0; i < count; i++) w.u16(0).u16(14).u16(0x0001).u16(0).u16(0).u16(0).u16(0);
  return w.done();
}

function fanOut(depth: number, width: number, referrers = 0): Uint8Array {
  const glyphs = [point(), point()];
  for (let d = 0; d < depth; d++) {
    const below = glyphs.length - 1;
    glyphs.push(composite(Array.from({ length: width }, () => ({ glyph: below }))));
  }
  const top = glyphs.length - 1;
  for (let i = 0; i < referrers; i++) glyphs.push(composite([{ glyph: top }]));
  return face(glyphs);
}

/** Glyph i references glyph i - 1, so each id's components come before it. */
function ascendingChain(length: number): Uint8Array {
  const glyphs = [point(), point()];
  for (let i = 0; i < length; i++) glyphs.push(composite([{ glyph: glyphs.length - 1 }]));
  return face(glyphs);
}

/** Nested levels of `width` components, each placing only empty glyphs. */
function emptyFanOut(depth: number, width = 255): Uint8Array {
  const glyphs = [new Uint8Array(0), point()];
  let below = 0;
  for (let d = 0; d < depth; d++) {
    glyphs.push(composite(Array.from({ length: width }, () => ({ glyph: below }))));
    below = glyphs.length - 1;
  }
  return face(glyphs);
}

/**
 * Under every point cap: C1 places one point among 254 empty glyphs, C2 is
 * 255 x C1, C3 is 255 x C2, and 45 glyphs reference C3 (2.99M placed points).
 */
function weightedFanOut(): Uint8Array {
  const glyphs = [new Uint8Array(0), point()];
  glyphs.push(composite([{ glyph: 1 }, ...Array.from({ length: 254 }, () => ({ glyph: 0 }))]));
  glyphs.push(composite(Array.from({ length: 255 }, () => ({ glyph: 2 }))));
  glyphs.push(composite(Array.from({ length: 255 }, () => ({ glyph: 3 }))));
  for (let i = 0; i < 45; i++) glyphs.push(composite([{ glyph: 4 }]));
  return face(glyphs);
}

function chain(length: number): Uint8Array {
  const glyphs = [point(), point()];
  for (let i = 0; i < length; i++) {
    const next = glyphs.length + 1;
    glyphs.push(composite([{ glyph: i === length - 1 ? 1 : next }]));
  }
  return face(glyphs);
}

export interface Adversary {
  name: string;
  face: () => Uint8Array;
  /** The refusal it must meet. */
  reason: string;
}

export const ADVERSARIES: Adversary[] = [
  {
    name: "composite fan-out, 3 levels of 255",
    face: () => fanOut(3, 255),
    reason: "glyph-totals",
  },
  {
    name: "composite fan-out, 8 levels of 255",
    face: () => fanOut(8, 255),
    reason: "glyph-totals",
  },
  {
    name: "two levels of 255 referenced by 200 glyphs",
    face: () => fanOut(2, 255, 200),
    reason: "placed-points",
  },
  { name: "a chain of 60,000 composites", face: () => chain(60_000), reason: "component-depth" },
  {
    name: "an ascending chain of 60,000 composites",
    face: () => ascendingChain(60_000),
    reason: "component-depth",
  },
  {
    name: "an ascending chain of 9 composites",
    face: () => ascendingChain(9),
    reason: "component-depth",
  },
  {
    name: "composite fan-out over empty glyphs, 8 levels of 255",
    face: () => emptyFanOut(8),
    reason: "placed-components",
  },
  {
    name: "a weighted fan-out under the point caps",
    face: weightedFanOut,
    reason: "placed-components",
  },
  {
    name: "1,000 glyphs of 65,535 repeated points",
    face: () => face(Array.from({ length: 1000 }, () => repeatFlood(65_535))),
    reason: "face-points",
  },
  {
    name: "a component offset past the coordinate limit",
    face: () => face([point(), point(16383, 0), composite([{ glyph: 1, dx: 32767 }])]),
    reason: "glyph-extent",
  },
  {
    name: "a component scaled past the coordinate limit",
    face: () =>
      face([point(), point(16383, 0), composite([{ glyph: 1, matrix: [0x7fff, 0, 0, 0x7fff] }])]),
    reason: "glyph-extent",
  },
  {
    name: "a mirrored component whose offset is scaled",
    face: () =>
      face([
        point(),
        point(),
        composite([{ glyph: 1, dx: 100, matrix: [-16384, 0, 0, 16384], flags: 0x0800 }]),
      ]),
    reason: "component-scaled-offset",
  },
  {
    name: "8,000 copies of one format 4 segment",
    face: () =>
      face([new Uint8Array(0), point()], {
        cmap: cmapFormat4(Array.from({ length: 8000 }, () => [0x41, 0x41, 0xffc0])),
      }),
    reason: "cmap4-range",
  },
  {
    name: "format 4 segments out of order",
    face: () =>
      face([new Uint8Array(0), point()], {
        cmap: cmapFormat4([
          [0x42, 0x42, 0xffbf],
          [0x41, 0x41, 0xffc0],
        ]),
      }),
    reason: "cmap4-range",
  },
  {
    name: "a format 12 subtable claiming 2^32 - 1 groups",
    face: () => face([new Uint8Array(0), point()], { cmap: cmapFormat12Claiming(0xffffffff) }),
    reason: "out-of-bounds",
  },
];

/** A face the rebuild must accept: 65,535 empty `kern` subtables are cheap to read. */
export function manyKernSubtables(): Uint8Array {
  return face([new Uint8Array(0), point()], { kern: emptyKernSubtables(65_535) });
}

/** A face whose glyph 2 places glyph 1 (one point at x = 1000) 100 units right. */
export function offsetComponent(): Uint8Array {
  return face([new Uint8Array(0), point(1000, 0), composite([{ glyph: 1, dx: 100 }])]);
}

/** A face whose only composite places two empty glyphs, so it is written empty. */
export function emptyComposite(): Uint8Array {
  return face([new Uint8Array(0), point(), composite([{ glyph: 0 }, { glyph: 0 }])]);
}

/** A composite whose one component is itself a composite that places no points. */
export function nestedEmptyComposite(): Uint8Array {
  return face([
    new Uint8Array(0),
    point(),
    composite([{ glyph: 0 }, { glyph: 0 }]),
    composite([{ glyph: 2 }, { glyph: 1 }]),
  ]);
}

/**
 * A face whose glyph 1 (one point at x = 0, header xMin 0) has an hmtx lsb of
 * 30, so a rasterizer draws it 30 units right of its coordinates, and whose
 * glyph 2 (one point at x = 1000, header xMin 0) has an lsb of 0.
 */
export function shiftedGlyphs(): Uint8Array {
  return face([new Uint8Array(0), point(0, 0), point(1000, 0)], { lsbs: [0, 30, 0] });
}
