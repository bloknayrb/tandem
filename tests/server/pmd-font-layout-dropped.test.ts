/**
 * HarfBuzz leaves out a layout table it cannot parse and still succeeds. The
 * rebuild must then refuse the face rather than lay it out without that
 * table (ADR-063 rules 5 and 8). The subsetter is replaced here by one that
 * hides GPOS, because which inputs make the real one do so is HarfBuzz's
 * business, not a fact this repo pins.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../src/server/file-io/pmd/fonts/hb-subset.js", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("../../src/server/file-io/pmd/fonts/hb-subset.js")>();
  return {
    ...real,
    // Renames GPOS in the output's table directory, so the output has none.
    subsetLayout: (face: Uint8Array, tags: Iterable<string>) => {
      const out = real.subsetLayout(face, tags);
      const tables = new DataView(out.buffer, out.byteOffset).getUint16(4);
      for (let i = 0; i < tables; i++) {
        const at = 12 + 16 * i;
        if (String.fromCharCode(...out.subarray(at, at + 4)) === "GPOS") out[at + 3] = 0x5a;
      }
      return out;
    },
  };
});

const { rebuildFace } = await import("../../src/server/file-io/pmd/fonts/rebuild.js");
const { holdsNothing } = await import("../../src/server/file-io/pmd/fonts/layout.js");

describe("a layout table HarfBuzz drops", () => {
  it("refuses the face", () => {
    const face = new Uint8Array(
      readFileSync(path.resolve(import.meta.dirname, "../fixtures/pmd-fonts/hinted.ttf")),
    );
    expect(rebuildFace(face, "pmd-x")).toEqual({ ok: false, reason: "layout-table-dropped" });
  });
});

describe("a layout table that holds nothing", () => {
  const bytes = (...words: number[]) =>
    new Uint8Array(words.flatMap((w) => [(w >> 8) & 0xff, w & 0xff]));
  it("is a GDEF of null offsets or a GSUB/GPOS without lookups", () => {
    expect(holdsNothing("GDEF", bytes(1, 0, 0, 0, 0, 0))).toBe(true);
    expect(holdsNothing("GDEF", bytes(1, 2, 0, 0, 0, 0, 0))).toBe(true);
    expect(holdsNothing("GDEF", bytes(1, 0, 12, 0, 0, 0))).toBe(false);
    expect(holdsNothing("GDEF", bytes(1, 2, 0, 0, 0, 0, 14))).toBe(false);
    expect(holdsNothing("GPOS", bytes(1, 0, 10, 12, 0))).toBe(true);
  });
  it("counts a GDEF whose sub-tables are all empty as holding nothing", () => {
    // GlyphClassDef -> ClassDef 2 with 0 ranges; HarfBuzz subsets it to nothing.
    expect(holdsNothing("GDEF", bytes(1, 0, 12, 0, 0, 0, 2, 0))).toBe(true);
    // ClassDef 1 with 0 glyphs, AttachList and LigCaretList with 0 entries.
    expect(holdsNothing("GDEF", bytes(1, 0, 12, 18, 22, 0, 1, 5, 0, 0, 0, 0, 0))).toBe(true);
    // Version 1.2: an empty MarkGlyphSetsDef.
    expect(holdsNothing("GDEF", bytes(1, 2, 0, 0, 0, 0, 14, 1, 0))).toBe(true);
    // One class range, or one mark set, is something.
    expect(holdsNothing("GDEF", bytes(1, 0, 12, 0, 0, 0, 2, 1, 3, 3, 1))).toBe(false);
    expect(holdsNothing("GDEF", bytes(1, 2, 0, 0, 0, 0, 14, 1, 1, 0, 0))).toBe(false);
    expect(holdsNothing("GPOS", bytes(1, 0, 10, 12, 10, 0))).toBe(true);
    expect(holdsNothing("GPOS", bytes(1, 0, 10, 12, 10, 1))).toBe(false);
    expect(holdsNothing("GSUB", bytes(1, 0, 10, 12, 14))).toBe(false); // cut short
  });
});
