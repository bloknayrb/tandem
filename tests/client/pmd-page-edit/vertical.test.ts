import { describe, expect, it } from "vitest";
import {
  judgedLines,
  verticalPass,
  worstBaseline,
} from "../../../src/client/editor/pmd-page-edit/vertical.js";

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
      want.map((w, i) => ({ page: 0, want: w, got: got[i], length: lengths[i] })),
      1,
    );
    const after = layout(lengths, natural);
    after.forEach((g, i) => expect(Math.abs(g - want[i])).toBeLessThan(1 / 64 + 1e-9));
  });

  it("never writes a negative length: a grown line above pushes the rest down", () => {
    const lines = [
      { page: 0, want: 10, got: 30, length: 0 },
      { page: 0, want: 20, got: 40, length: 4 },
    ];
    const out = verticalPass(lines, 1);
    expect(out[0]).toBe(0);
    expect(out[1]).toBe(4);
    expect(worstBaseline(lines)).toBe(20);
  });

  it("keeps a length whose read is not a number", () => {
    expect(verticalPass([{ page: 0, want: 10, got: Number.NaN, length: 3 }], 1)).toEqual([3]);
  });

  it("places a page's first line from the page's top, not from the page before", () => {
    const lines = [
      { page: 0, want: 10, got: 30, length: 0 }, // pushed, held at zero
      { page: 1, want: 10, got: 25, length: 40 },
    ];
    expect(verticalPass(lines, 1)).toEqual([0, 25]);
  });

  it("does not judge lines a block in browser flow pushed, and judges the rest", () => {
    // A flowing block at 50 on page 0; lines of blocks at 10 (before), 60 (after, page 0),
    // 70 (page 1, absorbed) and, with a page-1 first line held at zero, 80 (page 1).
    const at = (pos: number, page: number, got: number, length = 5) => ({
      pos,
      page,
      want: 10,
      got,
      length,
    });
    expect(
      judgedLines([at(10, 0, 10), at(60, 0, 30), at(70, 1, 10)], [{ at: 50, page: 0 }]),
    ).toEqual([true, false, true]);
    expect(
      judgedLines([at(10, 0, 10), at(70, 1, 30, 0), at(80, 1, 40)], [{ at: 50, page: 0 }]),
    ).toEqual([true, false, false]);
    expect(judgedLines([at(10, 0, 30)], [])).toEqual([true]);
    expect(worstBaseline([at(10, 0, 10), at(60, 0, 30)], [true, false])).toBe(0);
  });
});
