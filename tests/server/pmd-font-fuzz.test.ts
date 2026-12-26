/**
 * Fuzz test of the font rebuild (ADR-063 rule 5), whole and the layout walker alone.
 *
 * Each distinct fixture and sample face is mutated, seeded: bytes flipped,
 * the file cut short, a directory field or a table's field overwritten, a
 * table's bytes scrambled. Every result must be a refusal, or a face that
 * holds only allowlisted tables and that the rebuild leaves unchanged when
 * given it again (a fixed point, so nothing in it is outside what Tandem
 * writes). Nothing may throw anything but a refusal, or take more than a
 * second. A failure prints its seed.
 *
 * `scripts/pmd-font-ots.ts` writes the same batch (same seeds) for OTS in CI.
 */
import { describe, expect, it } from "vitest";
import { freshInstance } from "../../src/server/file-io/pmd/fonts/hb-subset.js";
import { walkAll } from "../../src/server/file-io/pmd/fonts/layout.js";
import { LayoutTable } from "../../src/server/file-io/pmd/fonts/layout-common.js";
import { rebuildFace } from "../../src/server/file-io/pmd/fonts/rebuild.js";
import { FontRefusal, readDirectory } from "../../src/server/file-io/pmd/fonts/sfnt.js";
import { distinctFaces, FUZZ_ROUNDS, mutate } from "../helpers/pmd-font-fuzz.js";
import { mulberry32 } from "../helpers/prng.js";

const ALLOWED = new Set([
  "head",
  "hhea",
  "maxp",
  "OS/2",
  "post",
  "cmap",
  "hmtx",
  "loca",
  "glyf",
  "name",
  "kern",
  "GDEF",
  "GSUB",
  "GPOS",
]);

describe("font rebuild fuzz", () => {
  for (const { name, face } of distinctFaces()) {
    it(name, () => {
      let accepted = 0;
      for (let round = 0; round < FUZZ_ROUNDS; round++) {
        const seed = round + 1;
        const input = mutate(face, seed);
        const started = performance.now();
        // A fresh HarfBuzz per input, as each file gets in the product.
        freshInstance();
        const r = rebuildFace(input, "pmd-fuzz-0");
        expect(performance.now() - started, `seed ${seed}`).toBeLessThan(1000);
        if (!r.ok) continue;
        accepted++;
        for (const tag of readDirectory(r.face).keys())
          expect(ALLOWED.has(tag), `seed ${seed} ${tag}`).toBe(true);
        // A rebuilt face is rebuilt again unchanged, except that the walker's
        // in-place cleaning can leave bytes nothing points to, which
        // HarfBuzz's next pass drops: so the second pass is the fixed point.
        const again = rebuildFace(r.face, "pmd-fuzz-0");
        expect(again.ok, `seed ${seed}`).toBe(true);
        if (!again.ok) continue;
        const third = rebuildFace(again.face, "pmd-fuzz-0");
        expect(third.ok && third.face, `seed ${seed}`).toEqual(again.face);
        // (head's checksum adjustment sums the whole file, layout tables included)
        const base = (f: Uint8Array) =>
          [...readDirectory(f)]
            .filter(([tag]) => !["GDEF", "GSUB", "GPOS"].includes(tag))
            .map(([tag, b]) => [
              tag,
              tag === "head" ? [...b.subarray(0, 8), ...b.subarray(12)] : b,
            ]);
        expect(base(again.face), `seed ${seed}`).toEqual(base(r.face));
      }
      // The mutations are not all fatal, so the accepted path is exercised too
      // (for every face the rebuild accepts unmutated).
      if (rebuildFace(face, "pmd-fuzz-0").ok) expect(accepted).toBeGreaterThan(0);
    });
  }
});

/**
 * The walker on its own, fed layout tables HarfBuzz would never write: each
 * rebuilt face's GSUB, GPOS and GDEF with bytes flipped, fields overwritten
 * or the table cut short. Only a refusal may escape, quickly.
 */
describe("layout walker fuzz", () => {
  /** An accepted table must also be one the walker leaves unchanged a second time. */
  // GSUB and GPOS are walked beside the face's own GDEF, unchanged, so a
  // lookup using a mark filtering set reaches its subtables.
  const walk = (tag: string, bytes: Uint8Array, numGlyphs: number, gdef?: Uint8Array) => {
    const t = new LayoutTable(bytes, tag, numGlyphs);
    const g = () => (gdef ? new LayoutTable(gdef.slice(), "GDEF", numGlyphs) : null);
    const out = walkAll(
      tag === "GDEF" ? t : g(),
      tag === "GSUB" ? t : null,
      tag === "GPOS" ? t : null,
      numGlyphs,
    );
    const again = new LayoutTable((out.get(tag) as Uint8Array).slice(), tag, numGlyphs);
    expect(
      walkAll(
        tag === "GDEF" ? again : g(),
        tag === "GSUB" ? again : null,
        tag === "GPOS" ? again : null,
        numGlyphs,
      ).get(tag),
    ).toEqual(out.get(tag));
  };
  for (const { name, face } of distinctFaces()) {
    const r = rebuildFace(face, "pmd-fuzz-0");
    if (!r.ok) continue;
    const dir = readDirectory(r.face);
    const numGlyphs = new DataView((dir.get("maxp") as Uint8Array).slice().buffer).getUint16(4);
    for (const tag of ["GSUB", "GPOS", "GDEF"]) {
      const table = dir.get(tag);
      if (!table) continue;
      it(`${name} ${tag}`, () => {
        for (let seed = 1; seed <= FUZZ_ROUNDS; seed++) {
          const input = mutateTable(table, seed);
          const started = performance.now();
          try {
            walk(tag, input, numGlyphs, tag === "GDEF" ? undefined : dir.get("GDEF"));
          } catch (e) {
            expect(e, `seed ${seed}`).toBeInstanceOf(FontRefusal);
          }
          expect(performance.now() - started, `seed ${seed}`).toBeLessThan(250);
        }
      });
    }
  }
});

/**
 * A copy of one table broken one of four ways, chosen by `seed`; the fourth
 * aims 16-bit fields at other places in the table, as an offset would, so
 * objects come to share bytes.
 */
function mutateTable(table: Uint8Array, seed: number): Uint8Array {
  // mulberry32, as `mutate` uses: a float LCG loses its low bits past 2^53.
  const rand = mulberry32(seed);
  const int = (n: number) => Math.floor(rand() * n);
  const out = table.slice();
  const v = new DataView(out.buffer);
  if (seed % 4 === 3) {
    for (let i = 0, n = 1 + int(4); i < n; i++) {
      const at = 2 * int(out.length >> 1);
      if (at + 2 <= out.length) v.setUint16(at, 2 * int(out.length >> 1));
    }
    return out;
  }
  if (seed % 4 === 0) return out.slice(0, int(out.length));
  if (seed % 4 === 1) {
    for (let i = 0, n = 1 + int(8); i < n; i++) out[int(out.length)] ^= 1 << int(8);
    return out;
  }
  for (let i = 0, n = 1 + int(4); i < n; i++) {
    const at = 2 * int(out.length >> 1);
    if (at + 2 <= out.length) v.setUint16(at, [0, 1, 2, 0xffff, 0x8000, int(0x10000)][int(6)]);
  }
  return out;
}
