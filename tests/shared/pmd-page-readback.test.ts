import { describe, expect, it } from "vitest";
import * as gaps from "../../src/shared/pmd/page-gaps.js";
import { readBack } from "../../src/shared/pmd/page-readback.js";

/**
 * A fake browser: each line lays its words out left to right from x0, each
 * word `widths[k]` wide, each gap its written width + margin (a textual gap
 * adds the glyph advance and the letter-spacing the caller would set, which
 * cancel to width + margin), truncated to whole LayoutUnits at `zoom` the
 * way Chromium truncates, so the quarter-unit nudge matters.
 */
function fakePage(x0: number, widths: number[], adv: number, textual: boolean[], zoom: number) {
  const unit = 1 / (64 * zoom);
  const trunc = (v: number) => Math.trunc(v / unit + 1e-9) * unit;
  const drawn = textual.map((t) => (t ? adv : 0));
  const writes: number[] = [];
  return {
    writes,
    io: {
      read() {
        const starts: number[] = [];
        const ends: number[] = [];
        let x = x0;
        widths.forEach((w, k) => {
          starts.push(x);
          ends.push(x + w);
          x += w + (k < drawn.length ? drawn[k] : 0);
        });
        return { starts: [starts], ends: [ends] };
      },
      write(_line: number, k: number, g: gaps.GapStyle, advance: number | null) {
        expect(advance === null).toBe(!textual[k]);
        drawn[k] = trunc(g.width + g.marginStart);
        writes.push(k);
      },
    },
  };
}

describe("readBack", () => {
  it("lands every word on its record start within a LayoutUnit", () => {
    const zoom = 1.25;
    const widths = [31.3, 12.07, 45.551, 8.2];
    const xs = [10, 45.9, 61.03, 110.2];
    const textual = [true, false, true];
    const page = fakePage(10, widths, 3.1, textual, zoom);
    const out = readBack([{ xs, textual }], page.io, gaps, zoom, 2);
    const { starts } = page.io.read();
    starts[0].forEach((s, k) => {
      expect(Math.abs(s - gaps.snap64(xs[k], zoom))).toBeLessThanOrEqual(1 / (64 * zoom));
    });
    expect(out.worst[0]).toBeLessThanOrEqual(1 / (64 * zoom));
    expect(out.advances[0]).toEqual(
      [3.1, 0, 3.1].map((a, k) => (textual[k] ? expect.closeTo(a, 9) : 0)),
    );
  });

  it("writes each gap once per pass plus the first write and the final put-back", () => {
    const page = fakePage(0, [10, 10], 2, [true], 1);
    readBack([{ xs: [0, 13], textual: [true] }], page.io, gaps, 1, 2);
    expect(page.writes).toEqual([0, 0, 0, 0]);
  });

  it("leaves the best state read when a line swings", () => {
    // A browser that draws every second write 0.5 px wide of what was asked.
    let n = 0;
    const page = fakePage(0, [10, 10], 2, [true], 1);
    const io = {
      read: page.io.read,
      write(l: number, k: number, g: gaps.GapStyle, a: number | null) {
        n++;
        page.io.write(l, k, n % 2 === 0 ? { ...g, width: g.width + 0.5 } : g, a);
      },
    };
    const out = readBack([{ xs: [0, 13], textual: [true] }], io, gaps, 1, 3);
    expect(out.worst[0]).toBeLessThan(0.5);
  });
});
