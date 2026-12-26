/**
 * Fuzz test of the font rebuild's Tandem-written half (ADR-063 rule 5).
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
import { assemble, rebuildBase } from "../../src/server/file-io/pmd/fonts/rebuild.js";
import { readDirectory } from "../../src/server/file-io/pmd/fonts/sfnt.js";
import { distinctFaces, FUZZ_ROUNDS, mutate } from "../helpers/pmd-font-fuzz.js";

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
        const r = rebuildBase(input, "pmd-fuzz-0");
        expect(performance.now() - started, `seed ${seed}`).toBeLessThan(1000);
        if (!r.ok) continue;
        accepted++;
        const out = assemble(r.tables);
        for (const tag of readDirectory(out).keys())
          expect(ALLOWED.has(tag), `seed ${seed} ${tag}`).toBe(true);
        // GPOS is the layout half's to rebuild; here it is only Tandem's own
        // (from `kern`), which a second pass has no `kern` to rewrite.
        r.tables.delete("GPOS");
        const again = rebuildBase(assemble(r.tables), "pmd-fuzz-0");
        expect(again.ok, `seed ${seed}`).toBe(true);
        if (again.ok) expect(assemble(again.tables), `seed ${seed}`).toEqual(assemble(r.tables));
      }
      // The mutations are not all fatal, so the accepted path is exercised too
      // (for every face the rebuild accepts unmutated).
      if (rebuildBase(face, "pmd-fuzz-0").ok) expect(accepted).toBeGreaterThan(0);
    });
  }
});
