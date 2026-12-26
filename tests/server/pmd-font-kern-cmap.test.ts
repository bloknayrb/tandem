/**
 * The font rebuild's `kern` and `cmap` choices (ADR-063 rule 5), checked
 * against how the shaper (harfrust, via read-fonts) reads the same tables:
 * `kern` is optional, so a fault in it never refuses the face; format 0
 * subtables are summed; a symbol `cmap` subtable wins whenever there is one.
 */
import { describe, expect, it } from "vitest";
import { readCmap, writeCmap } from "../../src/server/file-io/pmd/fonts/cmap.js";
import { readKern, writeKern } from "../../src/server/file-io/pmd/fonts/kern.js";
import { assemble, rebuildBase } from "../../src/server/file-io/pmd/fonts/rebuild.js";
import { Reader, readDirectory, Writer } from "../../src/server/file-io/pmd/fonts/sfnt.js";
import {
  emptyComposite,
  nestedEmptyComposite,
  shiftedGlyphs,
} from "../helpers/pmd-font-adversaries.js";

type Pair = [left: number, right: number, value: number];

/** A version 0 `kern` table whose subtables each store `length` as written (mod 2^16). */
function kern(subtables: { coverage?: number; pairs: Pair[] }[]): Uint8Array {
  const w = new Writer();
  w.u16(0).u16(subtables.length);
  for (const { coverage = 0x0001, pairs } of subtables) {
    w.u16(0)
      .u16((14 + 6 * pairs.length) & 0xffff)
      .u16(coverage)
      .u16(pairs.length)
      .u16(0)
      .u16(0)
      .u16(0);
    for (const [l, r, v] of pairs) w.u16(l).u16(r).i16(v);
  }
  return w.done();
}

const asObject = (pairs: Map<number, Map<number, number>>) =>
  Object.fromEntries([...pairs].map(([l, row]) => [l, Object.fromEntries(row)]));

describe("legacy kern", () => {
  it("walks subtables as the shaper does: the last one runs to the table's end", () => {
    const big: Pair[] = Array.from({ length: 11_000 }, (_, i) => [1, i + 2, -1]);
    // Its stored length wrapped, but as the last subtable it is read whole.
    const last = readKern(kern([{ pairs: [[3, 4, 7]] }, { pairs: big }]), 20_000);
    expect(last.get(1)?.size).toBe(11_000);
    expect(last.get(3)?.get(4)).toBe(7);
    // Not the last: the stored length is too short for its pairs, so the
    // shaper skips it, and so does Tandem.
    const first = readKern(kern([{ pairs: big }, { pairs: [] }]), 20_000);
    expect(first.has(1)).toBe(false);
  });

  it("follows a padded subtable's stored length to the next one", () => {
    const w = new Writer();
    w.u16(0).u16(2);
    w.u16(0).u16(24).u16(1).u16(1).u16(0).u16(0).u16(0).u16(1).u16(2).i16(5).u32(0);
    w.u16(0).u16(20).u16(1).u16(1).u16(0).u16(0).u16(0).u16(3).u16(4).i16(6);
    expect(asObject(readKern(w.done(), 10))).toEqual({ 1: { 2: 5 }, 3: { 4: 6 } });
  });

  it("skips a subtable whose pairs are out of order or repeated, and keeps the others", () => {
    const pairs = readKern(
      kern([
        {
          pairs: [
            [5, 6, 1],
            [1, 2, 1],
          ],
        },
        {
          pairs: [
            [1, 2, -10],
            [1, 2, -40],
          ],
        },
        { pairs: [[3, 4, 7]] },
      ]),
      10,
    );
    expect(asObject(pairs)).toEqual({ 3: { 4: 7 } });
  });

  it("keeps the subtables before one that runs past the table", () => {
    const table = kern([{ pairs: [[1, 2, 5]] }, { pairs: [[3, 4, 6]] }, { pairs: [] }]);
    new DataView(table.buffer).setUint16(4 + 20 + 2, 0xfff0);
    expect(asObject(readKern(table, 10))).toEqual({ 1: { 2: 5 } });
  });

  it("keeps the subtables before a header cut short", () => {
    const table = kern([{ pairs: [[1, 2, 5]] }]);
    const padded = new Uint8Array(table.length + 2);
    padded.set(table);
    new DataView(padded.buffer).setUint16(2, 3);
    expect(asObject(readKern(padded, 10))).toEqual({ 1: { 2: 5 } });
  });

  it("skips a last subtable cut short, never refusing the face", () => {
    const table = kern([{ pairs: [[1, 2, 5]] }, { pairs: [[3, 4, 6]] }]);
    expect(asObject(readKern(table.subarray(0, table.length - 2), 10))).toEqual({ 1: { 2: 5 } });
  });

  it("writes subtables whose lengths cannot wrap, and reads back what it wrote", () => {
    const big = new Map([[1, new Map(Array.from({ length: 25_000 }, (_, i) => [i + 2, -1]))]]);
    const table = writeKern(big);
    if (!table) throw new Error("no table");
    const r = new Reader(table, "kern");
    expect(r.u16(2)).toBe(3);
    let at = 4;
    for (let t = 0; t < 3; t++) {
      expect(r.u16(at + 2)).toBe(14 + 6 * r.u16(at + 6));
      expect(r.u16(at + 4)).toBe(0x0001);
      at += r.u16(at + 2);
    }
    expect(at).toBe(table.length);
    expect(asObject(readKern(table, 30_000))).toEqual(asObject(big));
    expect(writeKern(new Map([[1, new Map([[2, 0]])]]))).toBeNull();
  });
});

describe("cmap subtable choice", () => {
  /** A cmap with (3,1) mapping 'A' to glyph 1 and (3,0) mapping U+F041 to glyph 2. */
  function both(): Uint8Array {
    const format4 = (cp: number, g: number) => {
      const w = new Writer();
      w.u16(4).u16(32).u16(0).u16(4).u16(4).u16(1).u16(0);
      w.u16(cp).u16(0xffff).u16(0).u16(cp).u16(0xffff);
      w.u16((g - cp) & 0xffff)
        .u16(1)
        .u16(0)
        .u16(0);
      return w.done();
    };
    const w = new Writer();
    w.u16(0).u16(2);
    w.u16(3).u16(1).u32(20);
    w.u16(3).u16(0).u32(52);
    w.bytes(format4(0x41, 1)).bytes(format4(0xf041, 2));
    return w.done();
  }

  it("refuses a symbol subtable it cannot read rather than read the Unicode one", () => {
    const b = both();
    new DataView(b.buffer).setUint16(52, 6);
    expect(() => readCmap(b, 3)).toThrow(/cmap-format/);
  });

  it("refuses a symbol subtable mapping past the BMP, which format 4 cannot hold", () => {
    const w = new Writer();
    w.u16(0).u16(1).u16(3).u16(0).u32(12);
    w.u16(12).u16(0).u32(40).u32(0).u32(2);
    w.u32(0xf041).u32(0xf041).u32(1);
    w.u32(0x1f600).u32(0x1f600).u32(2);
    expect(() => readCmap(w.done(), 3)).toThrow(/cmap-symbol-supplementary/);
  });

  it("keeps U+180E, which is not a variation selector", () => {
    const w = new Writer();
    w.u16(0).u16(1).u16(3).u16(10).u32(12);
    w.u16(12).u16(0).u32(40).u32(0).u32(2);
    w.u32(0x180d).u32(0x180e).u32(1);
    w.u32(0x180f).u32(0x180f).u32(3);
    expect([...readCmap(w.done(), 4).map]).toEqual([[0x180e, 2]]);
  });

  it("takes the symbol subtable whenever the face has one, as the shaper does", () => {
    const cm = readCmap(both(), 3);
    expect(cm.symbol).toBe(true);
    expect([...cm.map]).toEqual([[0xf041, 2]]);
  });
});

describe("maxp counts only the composites written", () => {
  it("a composite that places no points, used by another, is a fixed point", () => {
    const once = rebuildBase(nestedEmptyComposite(), "pmd-x");
    if (!once.ok) throw new Error(once.reason);
    const twice = rebuildBase(assemble(once.tables), "pmd-x");
    if (!twice.ok) throw new Error(twice.reason);
    expect(twice.tables.get("maxp")).toEqual(once.tables.get("maxp"));
    expect(new Reader(once.tables.get("maxp") as Uint8Array, "maxp").u16(30)).toBe(1);
  });

  it("a composite that places no points is a fixed point", () => {
    const once = rebuildBase(emptyComposite(), "pmd-x");
    if (!once.ok) throw new Error(once.reason);
    const twice = rebuildBase(assemble(once.tables), "pmd-x");
    if (!twice.ok) throw new Error(twice.reason);
    expect(twice.tables.get("maxp")).toEqual(once.tables.get("maxp"));
    const maxp = new Reader(once.tables.get("maxp") as Uint8Array, "maxp");
    expect([maxp.u16(28), maxp.u16(30)]).toEqual([0, 0]);
  });
});

describe("glyph placement", () => {
  /** Each glyph's hmtx lsb minus its glyf header xMin: where a rasterizer moves it. */
  function shifts(face: Uint8Array): number[] {
    const dir = readDirectory(face);
    const hmtx = new Reader(dir.get("hmtx") as Uint8Array, "hmtx");
    const loca = new Reader(dir.get("loca") as Uint8Array, "loca");
    const glyf = new Reader(dir.get("glyf") as Uint8Array, "glyf");
    const long = new Reader(dir.get("head") as Uint8Array, "head").i16(50) === 1;
    const n = new Reader(dir.get("maxp") as Uint8Array, "maxp").u16(4);
    const at = (g: number) => (long ? loca.u32(4 * g) : 2 * loca.u16(2 * g));
    const metrics = new Reader(dir.get("hhea") as Uint8Array, "hhea").u16(34);
    const lsb = (g: number) =>
      g < metrics ? hmtx.i16(4 * g + 2) : hmtx.i16(4 * metrics + 2 * (g - metrics));
    return Array.from({ length: n }, (_, g) =>
      at(g + 1) === at(g) ? 0 : lsb(g) - glyf.i16(at(g) + 2),
    );
  }

  it("keeps every glyph where the file's lsb put it", () => {
    const face = shiftedGlyphs();
    const r = rebuildBase(face, "pmd-x");
    if (!r.ok) throw new Error(r.reason);
    const out = assemble(r.tables);
    expect(shifts(face)).toEqual([0, 30, 0]);
    expect(shifts(out)).toEqual([0, 30, 0]);
    // and `head` no longer claims every lsb is its glyph's xMin
    expect(new Reader(readDirectory(out).get("head") as Uint8Array, "head").u16(16) & 2).toBe(0);
  });
});

describe("cmap writing", () => {
  it("skips a record pointing outside the table", () => {
    const w = new Writer();
    w.u16(0).u16(2);
    w.u16(1).u16(0).u32(0xfff0);
    w.u16(3).u16(1).u32(20);
    w.u16(4).u16(32).u16(0).u16(4).u16(4).u16(1).u16(0);
    w.u16(0x41).u16(0xffff).u16(0).u16(0x41).u16(0xffff);
    w.u16((1 - 0x41) & 0xffff)
      .u16(1)
      .u16(0)
      .u16(0);
    expect([...readCmap(w.done(), 3).map]).toEqual([[0x41, 1]]);
  });

  it("writes format 12 alone when format 4's runs would not fit", () => {
    // Every other code point maps backwards, so no two make a run.
    const map = new Map(Array.from({ length: 9000 }, (_, i) => [0x4e00 + i, 9000 - i]));
    const table = writeCmap({ symbol: false, map });
    const r = new Reader(table, "cmap");
    expect([r.u16(2), r.u16(4), r.u16(6)]).toEqual([1, 3, 10]);
    expect(readCmap(table, 9001).map).toEqual(map);
  });
});
