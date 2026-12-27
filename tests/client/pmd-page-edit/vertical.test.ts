import { describe, expect, it } from "vitest";
import { verticalPass, worstBaseline } from "../../../src/client/editor/pmd-page-edit/vertical.js";

/** A fake column: each line's baseline is every length so far plus its own natural height. */
function layout(lengths: number[], natural: number[]): number[] {
  let y = 0;
  return lengths.map((len, i) => {
    y += len + natural[i];
    return y;
  });
}

describe("verticalPass", () => {
  it("lands every baseline on the record in one pass, from any start", () => {
    const want = [72, 86.5, 101, 140];
    const natural = [9.2, 6.1, 6.1, 7.3];
    let lengths = [0, 0, 0, 0];
    const got = layout(lengths, natural);
    lengths = verticalPass(
      want.map((w, i) => ({ want: w, got: got[i], length: lengths[i] })),
      1,
    );
    const after = layout(lengths, natural);
    after.forEach((g, i) => expect(Math.abs(g - want[i])).toBeLessThan(1 / 64 + 1e-9));
  });

  it("never writes a negative length: a grown line above pushes the rest down", () => {
    const lines = [
      { want: 10, got: 30, length: 0 },
      { want: 20, got: 40, length: 4 },
    ];
    const out = verticalPass(lines, 1);
    expect(out[0]).toBe(0);
    expect(out[1]).toBe(4);
    expect(worstBaseline(lines)).toBe(20);
  });

  it("keeps a length whose read is not a number", () => {
    expect(verticalPass([{ want: 10, got: Number.NaN, length: 3 }], 1)).toEqual([3]);
  });
});
