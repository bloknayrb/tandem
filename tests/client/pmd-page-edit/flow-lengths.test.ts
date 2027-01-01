import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  bodyLeftOf,
  centredBlock,
  flowLengths,
  pitchOf,
} from "../../../src/client/editor/pmd-page-edit/flow-lengths";
import { type ModelBlock, PX_PER_PT } from "../../../src/shared/pmd/page-model";

/** A block whose lines start at `xs` with baselines `ys`, on page 0 unless `pages` says. */
function model(xs: number[], ys: number[], pages: number[] = xs.map(() => 0)): ModelBlock {
  return {
    runs: [{ face: 0, size: 12, colour: "000000", features: [], lang: null }],
    lines: xs.map((x, i) => ({
      page: pages[i],
      baseline: ys[i],
      words: [{ from: i * 4, to: i * 4 + 3, x, run: 0 }],
    })),
    length: xs.length * 4,
    drawn: xs.length * 4,
    breaks: [],
    text: "abc ".repeat(xs.length),
  };
}

const SIZE = 12 * PX_PER_PT;

describe("flowLengths", () => {
  it("takes a paragraph's column from its own lines, its indent from line 0", () => {
    const f = flowLengths(model([120, 96, 96], [100, 120, 140]), [700, 716, 500], 96, 816, false);
    expect(f).toEqual({
      left: 96,
      width: 716 - 96 + 1,
      indent: 24,
      lineHeight: 20,
      lift: (20 - 0.5 * SIZE) / 2,
    });
  });

  it("gives a one-line block the body's column, margins taken as equal", () => {
    const f = flowLengths(model([96], [100]), [300], 96, 816, false)!;
    expect(f.left).toBe(96);
    expect(f.width).toBe(816 - 96 - 96 + 1);
    expect(f.indent).toBe(0);
    expect(f.lineHeight).toBeCloseTo(SIZE * 1.2);
  });

  it("keeps a first-column paragraph in its column (the newsletter)", () => {
    const f = flowLengths(model([60, 60], [100, 116]), [380, 376], 60, 816, false)!;
    expect(f.left + f.width).toBe(381);
  });

  it("gives a centred block no indent, and never runs past the page", () => {
    const f = flowLengths(model([300, 200], [100, 116]), [900, 600], 96, 816, true)!;
    expect(f.indent).toBe(0);
    expect(f.left + f.width).toBe(816);
  });

  it("gives up on what it can't read", () => {
    expect(flowLengths(model([96, 96], [1, 2]), [Number.NaN, 5], 96, 816, false)).toBeNull();
    expect(flowLengths(model([96, 96], [1, 2]), [5], 96, 816, false)).toBeNull();
  });
});

describe("pitchOf and bodyLeftOf", () => {
  it("takes the median step between baselines on one page", () => {
    expect(pitchOf(model([0, 0, 0, 0], [100, 120, 141, 160]))).toBe(20);
    expect(pitchOf(model([0, 0], [700, 90], [0, 1]))).toBeNull();
    expect(pitchOf(model([0], [100]))).toBeNull();
    expect(bodyLeftOf([model([120, 96], [1, 2]), model([100], [3])])).toBe(96);
    expect(bodyLeftOf([])).toBe(0);
  });
});

describe("centredBlock", () => {
  it("reads a caption's box classes and a block's own alignment", () => {
    const p = document.createElement("p");
    expect(centredBlock(p)).toBe(false);
    p.className = "pmd-in pmd-box-figure";
    expect(centredBlock(p)).toBe(true);
    const q = document.createElement("p");
    q.style.textAlign = "center";
    expect(centredBlock(q)).toBe(true);
    q.style.textAlign = "left";
    expect(centredBlock(q)).toBe(false);
  });

  it("knows every text-align rule editor.css has (a new one must be judged here)", () => {
    const css = readFileSync(path.join(process.cwd(), "src/client/editor/editor.css"), "utf8");
    const selectors = [...css.matchAll(/([^{}]+)\{[^}]*text-align\s*:/g)].map((m) =>
      m[1]
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .trim()
        .replace(/\s+/g, " "),
    );
    // Only the caption rule reaches a top-level textblock; the rest are table
    // cells and their captions, and the page-break band (never a textblock).
    expect(selectors).toEqual([
      expect.stringContaining("th"),
      ".tandem-editor .tandem-cell-align-left",
      ".tandem-editor .tandem-cell-align-center",
      ".tandem-editor .tandem-cell-align-right",
      ".tandem-editor .pmd-in.pmd-box-figure",
      ".tandem-editor .pmd-page-break:not(.pmd-reveal)",
      ".tandem-editor .pmd-table caption",
    ]);
  });
});

describe("a measured block's flow rules", () => {
  it("go in its page's sheet with its others, so unpairing writes none", async () => {
    const { pageSheetText, flowClass, columnClass, PE_ON } = await import(
      "../../../src/client/editor/pmd-page-edit/page-sheet"
    );
    const text = pageSheetText([
      {
        prefix: "pmd-pe-x3",
        runs: [],
        families: [],
        gaps: new Map(),
        margins: new Map(),
        flow: { left: 96, width: 625, indent: 24, lineHeight: 20, lift: 2 },
      },
    ]);
    expect(text).toContain(
      `.${PE_ON} .${flowClass("pmd-pe-x3")}{margin-inline-start:96px;width:625px;text-indent:24px;line-height:20px;margin-top:-2px}`,
    );
    expect(text).toContain(
      `.${PE_ON} .${columnClass("pmd-pe-x3")}{margin-inline-start:96px;width:625px}`,
    );
  });
});
