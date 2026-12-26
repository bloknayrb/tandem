/**
 * The font rebuild's `kern` and `cmap` choices (ADR-063 rule 5), checked
 * against how the shaper (harfrust, via read-fonts) reads the same tables:
 * `kern` is optional, so a fault in it never refuses the face; format 0
 * subtables are summed; a symbol `cmap` subtable wins whenever there is one.
 */
import { describe, expect, it } from "vitest";
import { readCmap } from "../../src/server/file-io/pmd/fonts/cmap.js";
import { readKern, writeKern } from "../../src/server/file-io/pmd/fonts/kern.js";
import { assemble, rebuildBase } from "../../src/server/file-io/pmd/fonts/rebuild.js";
import { Reader, Writer } from "../../src/server/file-io/pmd/fonts/sfnt.js";
import { emptyComposite } from "../helpers/pmd-font-adversaries.js";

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

  it("keeps the first copy of a pair repeated in one subtable", () => {
    const pairs = readKern(
      kern([
        {
          pairs: [
            [1, 2, -10],
            [1, 2, -10],
          ],
        },
      ]),
      10,
    );
    expect(pairs.get(1)?.get(2)).toBe(-10);
  });

  it("sums subtables, as the shaper does, override bit or not", () => {
    const pairs = readKern(
      kern([{ pairs: [[1, 2, -50]] }, { coverage: 0x0009, pairs: [[1, 2, 20]] }]),
      10,
    );
    expect(pairs.get(1)?.get(2)).toBe(-30);
  });

  it("skips cross-stream, vertical and format 2 subtables", () => {
    const pairs = readKern(
      kern([
        { coverage: 0x0005, pairs: [[1, 2, 9]] },
        { coverage: 0x0000, pairs: [[1, 3, 9]] },
        { coverage: 0x0201, pairs: [] },
        { pairs: [[1, 4, 9]] },
      ]),
      10,
    );
    expect(asObject(pairs)).toEqual({ 1: { 4: 9 } });
  });

  it("skips a pair naming a glyph the face lacks, and keeps the rest", () => {
    const pairs = readKern(
      kern([
        {
          pairs: [
            [1, 2, 5],
            [1, 99, 5],
          ],
        },
      ]),
      10,
    );
    expect(asObject(pairs)).toEqual({ 1: { 2: 5 } });
  });

  it("drops the whole table, never the face, when it is cut short", () => {
    const table = kern([{ pairs: [[1, 2, 5]] }]);
    expect(readKern(table.subarray(0, table.length - 2), 10).size).toBe(0);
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

  it("takes the symbol subtable whenever the face has one, as the shaper does", () => {
    const cm = readCmap(both(), 3);
    expect(cm.symbol).toBe(true);
    expect([...cm.map]).toEqual([[0xf041, 2]]);
  });
});

describe("maxp counts only the composites written", () => {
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
