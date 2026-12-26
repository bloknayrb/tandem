/**
 * The font rebuild against crafted faces (ADR-063 rule 5): composite fan-out,
 * deep chains, REPEAT point floods, overlapping `cmap` segments, components
 * placed past the coordinate limit. Each must be refused with its own reason,
 * quickly, and nothing but a refusal may escape. The faces are in
 * `tests/helpers/pmd-font-adversaries.ts`.
 */
import { describe, expect, it } from "vitest";
import { rebuildBase, rebuildFace } from "../../src/server/file-io/pmd/fonts/rebuild.js";
import {
  ADVERSARIES,
  manyKernSubtables,
  offsetComponent,
} from "../helpers/pmd-font-adversaries.js";

/** Far above what these take (a few ms each) and far below what they took unbounded. */
const BUDGET_MS = 1000;

describe("font rebuild against crafted faces", () => {
  for (const { name, face, reason } of ADVERSARIES) {
    it(`refuses ${name}`, () => {
      const input = face();
      const started = performance.now();
      const result = rebuildBase(input, "adversary");
      expect(performance.now() - started).toBeLessThan(BUDGET_MS);
      expect(result).toEqual({ ok: false, reason });
      // and the same on the whole path, HarfBuzz and the walker included
      expect(rebuildFace(input, "adversary")).toEqual({ ok: false, reason });
    });
  }

  it("reads 65,535 empty kern subtables quickly", () => {
    const started = performance.now();
    const result = rebuildFace(manyKernSubtables(), "adversary");
    expect(performance.now() - started).toBeLessThan(BUDGET_MS);
    expect(result.ok).toBe(true);
  });

  it("writes a component's offset mode explicitly, and boxes it where it is placed", () => {
    const result = rebuildBase(offsetComponent(), "adversary");
    if (!result.ok) throw new Error(result.reason);
    const glyf = result.tables.get("glyf") as Uint8Array;
    const loca = new DataView((result.tables.get("loca") as Uint8Array).slice().buffer);
    const at = loca.getUint16(2 * 2) * 2;
    const v = new DataView(glyf.buffer, glyf.byteOffset + at);
    expect([v.getInt16(2), v.getInt16(6)]).toEqual([1100, 1100]); // xMin, xMax
    expect(v.getUint16(10) & 0x1800).toBe(0x1000); // UNSCALED_COMPONENT_OFFSET only
  });
});
