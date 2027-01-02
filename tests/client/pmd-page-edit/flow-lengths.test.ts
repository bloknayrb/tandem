import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  bodyLeftOf,
  centredBlock,
  columnOf,
  flowLengths,
  nestedBlock,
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
      // No block after it: the next line one pitch below its last.
      drop: 20 - (20 - 0.5 * SIZE) / 2 - 0.5 * SIZE,
    });
  });

  it("puts a block typed after it at the next block's first line (PR 3027 Windows hand test)", () => {
    const m = model([120, 96, 96], [100, 120, 140]);
    const lift = (20 - 0.5 * SIZE) / 2;
    // The next item's first baseline 27 px below this one's last.
    expect(flowLengths(m, [700, 716, 500], 96, 816, false, [], true, 27)?.drop).toBe(
      27 - lift - 0.5 * SIZE,
    );
    // Never above its own box.
    expect(flowLengths(m, [700, 716, 500], 96, 816, false, [], true, 1)?.drop).toBe(0);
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

  // PR 3010 review 2, finding 1: a centred line 0 wider than the next.
  it("holds a centred caption's widest first line in its column", () => {
    const f = flowLengths(model([100, 180], [100, 116]), [500, 420], 96, 816, true)!;
    expect(f.left).toBe(100);
    expect(f.left + f.width).toBe(501);
  });

  // PR 3010 review 2, finding 2: several columns.
  it("keeps a one-line block in the column it is in, and a block's box in line 0's column", () => {
    const cols = [
      columnOf(model([60, 60], [100, 116]), [380, 376])!,
      columnOf(model([436, 436], [100, 116]), [756, 750])!,
    ];
    expect(cols).toEqual([
      { page: 0, left: 60, right: 380 },
      { page: 0, left: 436, right: 756 },
    ]);
    const second = flowLengths(model([436], [200]), [600], 60, 816, false, cols)!;
    expect([second.left, second.left + second.width]).toEqual([436, 757]);
    const first = flowLengths(model([60], [200]), [200], 60, 816, false, cols)!;
    expect([first.left, first.left + first.width]).toEqual([60, 381]);
    // No column holds it: the body's, as on a single-column page.
    const lone = flowLengths(model([60], [200]), [200], 60, 816, false)!;
    expect(lone.left + lone.width).toBe(816 - 60 + 1);
    // On into the next column: only line 0's lines count.
    const across = flowLengths(
      model([80, 60, 436], [100, 116, 100]),
      [380, 376, 700],
      60,
      816,
      false,
    )!;
    expect([across.left, across.left + across.width, across.indent]).toEqual([60, 381, 20]);
    expect(columnOf(model([60], [100]), [300])).toBeNull();
  });

  it("starts a one-line list item's column at its own text, right of its marker (L2b)", () => {
    const cols = [columnOf(model([436, 436], [100, 116]), [756, 750])!];
    // An item's text at 454, in the second column whose paragraphs start at 436.
    const item = flowLengths(model([454], [200]), [600], 60, 816, false, cols, true)!;
    expect([item.left, item.left + item.width, item.indent]).toEqual([454, 757, 0]);
    // The same line as a paragraph takes the column's left, its start an indent.
    const para = flowLengths(model([454], [200]), [600], 60, 816, false, cols)!;
    expect([para.left, para.indent]).toEqual([436, 18]);
    // With no column holding it, its right is the body's.
    const lone = flowLengths(model([90], [200]), [300], 60, 816, false, [], true)!;
    expect([lone.left, lone.left + lone.width]).toEqual([90, 816 - 60 + 1]);
    // Two lines or more: its wrapped lines' start, as any block.
    const two = flowLengths(model([90, 90], [200, 216]), [500, 480], 60, 816, false, [], true)!;
    expect([two.left, two.indent]).toEqual([90, 0]);
  });

  it("never centres a top-level caption in a list item's column (PR 3027 review 11, finding 1)", () => {
    // The body's column [60, 756], and a two-line item indented to 84.
    const body = columnOf(model([60, 60], [100, 116]), [756, 750])!;
    const item = columnOf(model([84, 84], [140, 156]), [700, 690], true)!;
    expect(item.nested).toBe(true);
    const caption = flowLengths(model([300], [300]), [500], 60, 816, true, [body, item])!;
    expect([caption.left, caption.left + caption.width]).toEqual([60, 757]);
    // A nested one-liner may still take it.
    const inItem = flowLengths(model([84], [300]), [300], 60, 816, false, [body, item], true)!;
    expect(inItem.left + inItem.width).toBe(701);
  });

  it("knows a leaf in a list, item or quote from one at the top level", () => {
    const root = document.createElement("div");
    root.innerHTML = "<p>a</p><ul><li><p>b</p></li></ul><blockquote><p>c</p></blockquote>";
    const [top, inItem, inQuote] = [...root.querySelectorAll("p")];
    expect([nestedBlock(top), nestedBlock(inItem), nestedBlock(inQuote)]).toEqual([
      false,
      true,
      true,
    ]);
    expect(nestedBlock(null)).toBe(false);
  });

  it("gives a centred block no indent, and never runs past the page", () => {
    const f = flowLengths(model([300, 200], [100, 116]), [900, 600], 96, 816, true)!;
    expect(f.indent).toBe(0);
    expect(f.left + f.width).toBe(816);
  });

  it("keeps a nested centred one-line block in its column, not from its own start", () => {
    // PR 3027 review 3, finding 3: the box the page centred it in.
    const top = flowLengths(model([300], [100]), [500], 96, 816, true)!;
    const nested = flowLengths(model([300], [100]), [500], 96, 816, true, [], true)!;
    expect(nested.left).toBe(top.left);
    expect(nested.width).toBe(top.width);
    // Not centred, nested: from its own start.
    expect(flowLengths(model([300], [100]), [500], 96, 816, false, [], true)!.left).toBe(300);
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
        flow: { left: 96, width: 625, indent: 24, lineHeight: 20, lift: 2, drop: 0 },
      },
    ]);
    expect(text).toContain(
      `.${PE_ON} .${flowClass("pmd-pe-x3")}{--pmd-pe-left:96px;width:625px;text-indent:24px;line-height:20px !important;--pmd-pe-top:-2px}`,
    );
    expect(text).toContain(
      `.${PE_ON} .${columnClass("pmd-pe-x3")}{--pmd-pe-left:96px;width:625px}`,
    );
  });

  it("give a typed block after it the face of its main run and its pitch (Windows fault 2)", async () => {
    const { pageSheetText, textClass, PE_ON } = await import(
      "../../../src/client/editor/pmd-page-edit/page-sheet"
    );
    const run = (size: number) => ({ face: 0, size, colour: "000000", features: [], lang: null });
    const text = pageSheetText([
      {
        prefix: "pmd-pe-x4",
        runs: [run(18), run(12)],
        families: [`pmd-${"a".repeat(59)}`, `pmd-${"b".repeat(59)}`],
        main: 1,
        gaps: new Map(),
        margins: new Map(),
        flow: { left: 96, width: 625, indent: 0, lineHeight: 20, lift: 0, drop: 7.5 },
      },
    ]);
    const cls = `.${PE_ON} .${textClass("pmd-pe-x4")}`;
    expect(text).toContain(`${cls}{font-family:"pmd-${"b".repeat(59)}";font-size:16px;`);
    expect(text).toContain(
      `${cls}{line-height:20px !important;--pmd-pe-top:7.5px;--pmd-pe-after:7.5px}`,
    );
    // No weight, style or synthesis: bold or italic typed there still shows (review 1, finding 1).
    const face = text.split("\n").find((r) => r.startsWith(`${cls}{font-family`)) ?? "";
    expect(face).not.toMatch(/font-weight|font-style|font-synthesis/);
  });

  it("take a block's main run as the one with most characters", async () => {
    const { mainRun } = await import("../../../src/client/editor/pmd-page-edit/page-sheet");
    const w = (from: number, to: number, run: number) => ({ from, to, run });
    const plain = { face: 0, size: 10, features: [] as [string, number][] };
    const bold = { ...plain, face: 1 };
    // A short bold lead-in, then the plain rest: the plain run, not the first.
    expect(
      mainRun({
        runs: [bold, plain],
        lines: [{ words: [w(0, 4, 0), w(5, 12, 1)] }, { words: [w(13, 20, 1)] }],
      }),
    ).toBe(1);
    expect(mainRun({ runs: [bold, plain], lines: [{ words: [w(0, 3, 0), w(4, 7, 1)] }] })).toBe(0);
    // A word whose run the model lacks counts for no face (PR 3025 review 6).
    expect(mainRun({ runs: [bold, plain], lines: [{ words: [w(0, 30, 9), w(31, 33, 1)] }] })).toBe(
      1,
    );
    // One run per line, as real models are: a long bold first line against
    // four plain lines, each its own run, gives the plain face's first run
    // (PR 3025 review 2, finding 1).
    expect(
      mainRun({
        runs: [bold, plain, plain, plain, plain],
        lines: [
          { words: [w(0, 60, 0)] },
          { words: [w(60, 110, 1)] },
          { words: [w(110, 160, 2)] },
          { words: [w(160, 210, 3)] },
          { words: [w(210, 260, 4)] },
        ],
      }),
    ).toBe(1);
    expect(mainRun({ runs: [], lines: [] })).toBe(0);
  });
});
