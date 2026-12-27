/**
 * The read-back loop of an editable page's gaps (ADR-063 rule 1), shared by
 * the product's plugin and the fidelity check (`scripts/pmd-fidelity/draw.ts`,
 * which loads it into the page as `window.__readback`, so this module may
 * import nothing at run time: the gap functions are passed in).
 *
 * Whole-page passes, never one read per gap: reset every gap, read every word with every gap
 * at its glyph's own advance (no margin on a split word's second part);
 * write every gap from each word's own width as if every earlier word sat at
 * its record start; then `corrections` times read again and correct each gap
 * by its own share of the miss; after a last read put each line back in the
 * best state it was read in, so a line that swings between two states ends
 * in the better one.
 *
 * Lengths are CSS px. A textual gap (separator text, written as the first
 * character's letter-spacing) is given to `write` with that letter-spacing,
 * `width + marginStart - advance` (the glyph's own advance, read after
 * `reset`): this module is the one place that formula lives.
 */
import type { GapStyle } from "./page-gaps.js";

export interface ReadbackLine {
  /** Each word's record start, CSS px from the page's left edge. */
  xs: number[];
  /** Per gap: separator text (true) or a split word's margin (false). */
  textual: boolean[];
}

export interface ReadbackIO {
  /**
   * Draw every textual gap at its glyph's own advance (no letter-spacing) and
   * every split word's margin zero. Called first, so a read-back run again (fonts loaded, the
   * zoom changed) takes each advance from the bare glyph, not from the glyph
   * plus the letter-spacing an earlier run left.
   */
  reset(): void;
  /** Every line's word starts and ends, as drawn now. */
  read(): { starts: number[][]; ends: number[][] };
  /**
   * Draw gap `k` of line `line`: a textual gap as `letterSpacing` on its first
   * character, a split word's margin (`letterSpacing` null) as `gap`'s width plus margin.
   */
  write(line: number, k: number, gap: GapStyle, letterSpacing: number | null): void;
}

export interface GapFns {
  snap64(v: number, zoom: number): number;
  gapStyle(nextStart: number, end: number, zoom: number): GapStyle;
  correctGap(gap: GapStyle, target: number, measured: number, zoom: number): GapStyle;
}

export interface ReadbackResult {
  /** Per line, per gap: the style left drawn. */
  gaps: GapStyle[][];
  /** Per line, per gap: the textual gap's glyph advance (0 for a split word). */
  advances: number[][];
  /** Per line: its worst start miss in the state left drawn, CSS px. */
  worst: number[];
}

export function readBack(
  lines: readonly ReadbackLine[],
  io: ReadbackIO,
  fns: GapFns,
  snapZoom: number,
  corrections: number,
): ReadbackResult {
  const { snap64, gapStyle, correctGap } = fns;
  io.reset();
  const first = io.read();
  const advances = lines.map((l, i) =>
    l.textual.map((t, k) => (t ? first.starts[i][k + 1] - first.ends[i][k] : 0)),
  );
  const put = (i: number, k: number, g: GapStyle) =>
    io.write(i, k, g, lines[i].textual[k] ? g.width + g.marginStart - advances[i][k] : null);
  const gaps = lines.map((l, i) =>
    l.textual.map((_, k) => {
      const s = first.starts[i];
      const from = k === 0 ? s[0] : snap64(l.xs[k], snapZoom);
      const end = from + first.ends[i][k] - s[k];
      const g = gapStyle(l.xs[k + 1], end, snapZoom);
      put(i, k, g);
      return g;
    }),
  );
  const worstOf = (l: ReadbackLine, starts: number[]) =>
    starts.reduce(
      (w, x, k) => (k === 0 ? w : Math.max(w, Math.abs(x - snap64(l.xs[k], snapZoom)))),
      0,
    );
  // Starts from the first write, so a line whose every read is NaN keeps it.
  const best = lines.map((_, i) => ({ worst: Infinity, gaps: gaps[i].map((g) => ({ ...g })) }));
  const score = (starts: number[][]) =>
    lines.forEach((l, i) => {
      const w = worstOf(l, starts[i]);
      if (w < best[i].worst) best[i] = { worst: w, gaps: gaps[i].map((g) => ({ ...g })) };
    });
  for (let pass = 0; pass < corrections; pass++) {
    const { starts } = io.read();
    score(starts);
    lines.forEach((l, i) =>
      l.textual.forEach((_, k) => {
        // Word k+1's miss includes the gaps before it, corrected in this same
        // pass, so gap k takes only what word k+1 misses beyond word k.
        const before = k === 0 ? 0 : snap64(l.xs[k], snapZoom) - starts[i][k];
        gaps[i][k] = correctGap(gaps[i][k], l.xs[k + 1], starts[i][k + 1] + before, snapZoom);
        put(i, k, gaps[i][k]);
      }),
    );
  }
  score(io.read().starts);
  lines.forEach((l, i) => {
    gaps[i] = best[i].gaps;
    l.textual.forEach((_, k) => put(i, k, gaps[i][k]));
  });
  return { gaps, advances, worst: best.map((b) => b.worst) };
}

/**
 * Text sizes, CSS px, at which `advancesWholePixel` is asked: chosen so a
 * subpixel advance of an ordinary glyph lands off a whole pixel at most of them.
 */
export const WHOLE_PIXEL_PROBE_SIZES = [10.3, 11.7, 13.1, 14.9, 17.3] as const;
/** How many times the probe glyph is repeated at each size. */
export const WHOLE_PIXEL_PROBE_REPEAT = 23;

/**
 * Whether the browser rounds glyph advances to whole CSS pixels, from the
 * widths of one glyph repeated `WHOLE_PIXEL_PROBE_REPEAT` times at each of
 * `WHOLE_PIXEL_PROBE_SIZES` (CSS px, at zoom 1). Linux Chromium does this when
 * the system's font settings turn subpixel positioning off (ADR-063 rule 6);
 * the gaps are then drawn as letter-spacing on whole-pixel glyphs and cannot
 * meet the engine's starts, so editing is refused. True only when every width
 * is a whole pixel and no width is empty: a subpixel browser would have to
 * land on a whole pixel at every size at once. A whole pixel is a CSS pixel or
 * a device pixel (1/`dpr` CSS px), since a browser may round to either on a
 * screen with a pixel ratio above 1; each within one 1/64 CSS px LayoutUnit.
 */
export function advancesWholePixel(widths: readonly number[], dpr = 1): boolean {
  if (widths.length !== WHOLE_PIXEL_PROBE_SIZES.length) return false;
  // Widths are read on the 1/64 CSS px LayoutUnit grid, so a sum of whole
  // device pixels can sit up to a unit off one (at a ratio of 1.75, 23 whole
  // device pixels are k/1.75 CSS px, snapped): judge within one unit.
  const whole = (scale: number) =>
    widths.every((w) => w > 0 && Math.abs(w - Math.round(w * scale) / scale) <= 1 / 64 + 1e-9);
  return whole(1) || (Number.isFinite(dpr) && dpr > 0 && whole(dpr));
}
