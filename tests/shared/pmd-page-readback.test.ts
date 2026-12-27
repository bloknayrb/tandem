import { describe, expect, it } from "vitest";
import * as gaps from "../../src/shared/pmd/page-gaps.js";
import {
  advancesWholePixel,
  readBack,
  WHOLE_PIXEL_PROBE_REPEAT,
  WHOLE_PIXEL_PROBE_SIZES,
} from "../../src/shared/pmd/page-readback.js";

/**
 * A fake browser: each line lays its words out left to right from x0, each
 * word `widths[k]` wide, each gap its written width + margin (a textual gap
 * adds the glyph advance and the letter-spacing the caller would set, which
 * cancel to width + margin), truncated to whole LayoutUnits at `zoom` the
 * way Chromium truncates, so the quarter-unit nudge matters.
 */
function fakePage(
  x0: number,
  widths: number[],
  adv: number,
  textual: boolean[],
  zoom: number,
  leftover = 0,
) {
  const unit = 1 / (64 * zoom);
  const trunc = (v: number) => Math.trunc(v / unit + 1e-9) * unit;
  // `leftover`: letter-spacing an earlier read-back left on every textual gap.
  const drawn = textual.map((t) => (t ? adv + leftover : 0));
  const writes: number[] = [];
  return {
    writes,
    io: {
      reset() {
        textual.forEach((t, k) => {
          drawn[k] = t ? adv : 0;
        });
      },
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
      write(_line: number, k: number, g: gaps.GapStyle, letterSpacing: number | null) {
        expect(letterSpacing === null).toBe(!textual[k]);
        // As the browser does: a textual gap is its glyph's own advance plus
        // the letter-spacing it was given.
        const asked = letterSpacing === null ? g.width + g.marginStart : adv + letterSpacing;
        drawn[k] = trunc(asked);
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

  it("takes each advance from the bare glyph when an earlier run left letter-spacing", () => {
    const zoom = 1;
    const widths = [20, 15, 9];
    const xs = [0, 24.3, 44.9];
    const textual = [true, true];
    const page = fakePage(0, widths, 2.75, textual, zoom, 1.7);
    const out = readBack([{ xs, textual }], page.io, gaps, zoom, 2);
    expect(out.advances[0]).toEqual([expect.closeTo(2.75, 9), expect.closeTo(2.75, 9)]);
    page.io.read().starts[0].forEach((s, k) => {
      expect(Math.abs(s - gaps.snap64(xs[k], zoom))).toBeLessThanOrEqual(1 / 64);
    });
  });

  it("writes each gap once per pass plus the first write and the final put-back", () => {
    const page = fakePage(0, [10, 10], 2, [true], 1);
    readBack([{ xs: [0, 13], textual: [true] }], page.io, gaps, 1, 2);
    expect(page.writes).toEqual([0, 0, 0, 0]);
  });

  it("puts each line back in the best state it was read in", () => {
    // A browser that draws any gap value other than the first one written
    // 0.5 px wide of what was asked, so every correction makes it worse.
    const page = fakePage(0, [10, 10], 2, [true], 1);
    let first: number | null = null;
    const io = {
      reset: page.io.reset,
      read: page.io.read,
      write(l: number, k: number, g: gaps.GapStyle, a: number | null) {
        first ??= g.width;
        page.io.write(l, k, g.width === first ? g : { ...g, width: g.width + 0.5 }, a);
      },
    };
    const out = readBack([{ xs: [0, 13], textual: [true] }], io, gaps, 1, 2);
    const again = page.io.read().starts[0][1];
    expect(Math.abs(again - 13)).toBeLessThan(1 / 64);
    expect(out.gaps[0][0].width).toBe(first);
  });
});

describe("advancesWholePixel", () => {
  // An "n" advance is about 0.55 em in an ordinary face.
  const widths = (round: boolean) =>
    WHOLE_PIXEL_PROBE_SIZES.map((size) => {
      const adv = size * 0.553;
      return WHOLE_PIXEL_PROBE_REPEAT * (round ? Math.round(adv) : adv);
    });

  it("finds advances rounded to whole pixels", () => {
    expect(advancesWholePixel(widths(true))).toBe(true);
  });

  it("does not call subpixel advances whole-pixel", () => {
    expect(widths(false).some((w) => Math.abs(w - Math.round(w)) > 1 / 128)).toBe(true);
    expect(advancesWholePixel(widths(false))).toBe(false);
  });

  it("finds advances rounded to whole device pixels at a pixel ratio above 1", () => {
    // At a ratio of 2, each advance is a whole number of half CSS px.
    const half = WHOLE_PIXEL_PROBE_SIZES.map(
      (size) => (WHOLE_PIXEL_PROBE_REPEAT * Math.round(size * 0.553 * 2)) / 2,
    );
    expect(half.some((w) => !Number.isInteger(w))).toBe(true);
    expect(advancesWholePixel(half)).toBe(false);
    expect(advancesWholePixel(half, 2)).toBe(true);
    expect(advancesWholePixel(widths(false), 2)).toBe(false);
    expect(advancesWholePixel(widths(true), 1.25)).toBe(true);
  });

  it("allows one LayoutUnit at a fractional pixel ratio", () => {
    // Whole device pixels at p/q, read back snapped to the 1/64 CSS px grid.
    for (const dpr of [1.25, 1.5, 1.75]) {
      const snapped = WHOLE_PIXEL_PROBE_SIZES.map((size) => {
        const devicePx = WHOLE_PIXEL_PROBE_REPEAT * Math.round(size * 0.553 * dpr);
        return Math.round((devicePx / dpr) * 64) / 64;
      });
      expect(advancesWholePixel(snapped, dpr)).toBe(true);
      expect(advancesWholePixel(widths(false), dpr)).toBe(false);
    }
  });

  it("needs every size, each width whole and not empty", () => {
    const w = widths(true);
    expect(advancesWholePixel(w.slice(1))).toBe(false);
    expect(advancesWholePixel(w.map((x, i) => (i === 2 ? x + 0.3 : x)))).toBe(false);
    expect(advancesWholePixel(w.map(() => 0))).toBe(false);
  });
});
