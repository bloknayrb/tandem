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

describe("a layout table HarfBuzz drops", () => {
  it("refuses the face", () => {
    const face = new Uint8Array(
      readFileSync(path.resolve(import.meta.dirname, "../fixtures/pmd-fonts/hinted.ttf")),
    );
    expect(rebuildFace(face, "pmd-x")).toEqual({ ok: false, reason: "layout-table-dropped" });
  });
});
