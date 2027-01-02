import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { mdastToYDoc } from "../../../src/server/file-io/mdast-ydoc.js";
import { type LayoutRuns, runsOf } from "../../../src/server/file-io/pmd/block-runs.js";
import { bodyText, parseContainer } from "../../../src/server/file-io/pmd/container.js";
import { loadPmd } from "../../../src/server/file-io/pmd/file.js";
import {
  checkPageSvg,
  PmdLayout,
  prepareForLayout,
  wasm,
} from "../../../src/server/file-io/pmd/layout-engine.js";
import { bodyPaths } from "../../../src/server/file-io/pmd/layout-hits.js";
import {
  blockedOwners,
  STRIP_BUDGET,
  StripBudget,
  stripPage,
} from "../../../src/server/file-io/pmd/page-strip.js";
import type { RecordPage } from "../../../src/server/file-io/pmd/record-runs.js";
import { editorBlocks } from "../../../src/server/file-io/pmd-block-text.js";

const module = await wasm.compile(readFileSync("vendor/pmd-web/pmd.wasm"));

function laidOut(path: string): { layout: PmdLayout; runs: LayoutRuns } {
  const src = readFileSync(path, "utf8");
  const prepared = prepareForLayout(src);
  if (!prepared.ok) throw new Error("not laid out");
  const layout = new PmdLayout(module, prepared.text);
  const parsed = parseContainer(prepared.text);
  if (!parsed.ok) throw new Error("not a container");
  const doc = new Y.Doc();
  mdastToYDoc(doc, loadPmd(src).tree);
  const runs = runsOf(layout.record(), bodyPaths(bodyText(parsed.container)), editorBlocks(doc));
  if (!runs) throw new Error("no runs");
  return { layout, runs };
}

/** The left-out map for page `n`: each run's first word to its block's ordinal. */
function leftOn(runs: LayoutRuns, n: number, ordinals?: number[]): Map<number, number> {
  const out = new Map<number, number>();
  for (const b of runs.blocks) {
    if (ordinals && !ordinals.includes(b.ordinal)) continue;
    b.runs.forEach((r, i) => {
      if (r.page === n) out.set(b.firstWord[i], b.ordinal);
    });
  }
  return out;
}

const glyphLines = (svg: string) => svg.split("\n").filter((l) => l.startsWith("<g "));
const rectLines = (svg: string) => svg.split("\n").filter((l) => l.startsWith("<rect x="));

describe("stripPage on the samples", () => {
  const SAMPLES = [
    "tests/fixtures/pmd/article.pmd",
    "tests/fixtures/pmd/form.pmd",
    "tests/fixtures/pmd/invoice.pmd",
    "tests/fixtures/pmd/report.pmd",
    "tests/fixtures/pmd-fidelity/fidelity.pmd",
  ];

  it.each(SAMPLES)("leaves out exactly the matched blocks' words on every page of %s", (path) => {
    const { layout, runs } = laidOut(path);
    for (let n = 0; n < layout.info.pages; n++) {
      const svg = layout.page(n);
      const left = leftOn(runs, n);
      const out = stripPage(svg, runs.pages[n], left);
      expect(out.removed).not.toBeNull();
      expect(checkPageSvg(out.svg)).toBe(true);
      const leftWords = [...left.keys()].reduce((sum, first) => {
        const run = runs.blocks
          .flatMap((b) => b.runs.map((r, i) => ({ r, first: b.firstWord[i] })))
          .find((x) => x.r.page === n && x.first === first)!;
        return sum + run.r.words.length;
      }, 0);
      expect(glyphLines(out.svg)).toHaveLength(glyphLines(svg).length - leftWords);
      expect(out.removed).toEqual([...new Set(left.values())].sort((a, b) => a - b));
    }
  });

  it("removes a file comment's highlight with its block, even though it comes before the block's line", () => {
    const { layout, runs } = laidOut("tests/fixtures/pmd/report.pmd");
    const svg = layout.page(0);
    const highlights = (s: string) => rectLines(s).filter((l) => l.includes("#ffe98a"));
    const before = highlights(svg).length;
    expect(before).toBeGreaterThan(0);
    const out = stripPage(svg, runs.pages[0], leftOn(runs, 0));
    expect(out.removed).not.toBeNull();
    expect(highlights(out.svg).length).toBeLessThan(before);
    // Kept, it stays.
    expect(highlights(stripPage(svg, runs.pages[0], new Map()).svg)).toHaveLength(before);
  });

  it("removes a link's underline with its block, and keeps a heading's rule", () => {
    const { layout, runs } = laidOut("tests/fixtures/pmd/report.pmd");
    const svg = layout.page(0);
    const marks = runs.pages[0].marks ?? [];
    const links = marks.filter((m) => m.kind === "link");
    expect(links.length).toBeGreaterThan(0);
    const out = stripPage(svg, runs.pages[0], leftOn(runs, 0));
    // Every rect inside a link's box went; the white sheet stays.
    const underlines = marks.filter(
      (m) =>
        m.kind === "rect" &&
        links.some(
          (l) => m.x >= l.x && m.y >= l.y && m.x + m.w <= l.x + l.w && m.y + m.h <= l.y + l.h,
        ),
    );
    expect(underlines.length).toBeGreaterThan(0);
    expect(rectLines(out.svg)).toHaveLength(rectLines(svg).length - underlines.length);

    const article = laidOut("tests/fixtures/pmd/article.pmd");
    const page = article.layout.page(0);
    const rules = (s: string) => rectLines(s).filter((l) => l.includes("#999999"));
    const stripped = stripPage(page, article.runs.pages[0], leftOn(article.runs, 0));
    expect(stripped.removed).not.toBeNull();
    expect(rules(stripped.svg)).toEqual(rules(page));
  });
});

// A hand-made page: one font glyph, runs and rects as the writer draws them.
const HEAD = [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 595.276 841.890" width="595.276pt" height="841.890pt">',
  '<rect width="595.276" height="841.890" fill="#fff"/>',
  "<defs>",
  '<path id="f0g1" d="M0 0L1 1Z"/>',
  "</defs>",
];
const glyph = (x: number, y: number, fill = "000000") =>
  `<g fill="#${fill}"><use href="#f0g1" transform="translate(${(x / 1000).toFixed(3)} ${(y / 1000).toFixed(3)}) scale(0.0105 -0.0105)"/></g>`;
const rect = (x: number, y: number, w: number, h: number, fill: string) =>
  `<rect x="${(x / 1000).toFixed(3)}" y="${(y / 1000).toFixed(3)}" width="${(w / 1000).toFixed(3)}" height="${(h / 1000).toFixed(3)}" fill="#${fill}"/>`;

function run(block: number, baseline: number, xs: number[]) {
  return {
    block,
    baseline,
    face: 0,
    size: 10500,
    colour: "000000",
    features: [],
    lang: null,
    words: xs.map((x) => ({ x, text: "w" })),
  };
}

/** Two paragraphs, 15 pt apart, one word each. */
function twoLines(marks: RecordPage["marks"], extra: string[] = []) {
  const page: RecordPage = {
    width: 595276,
    height: 841890,
    runs: [run(1, 100000, [70000]), run(3, 115000, [70000])],
    marks,
  };
  const svg = [...HEAD, ...extra, glyph(70000, 100000), glyph(70000, 115000), "</svg>", ""].join(
    "\n",
  );
  return { page, svg };
}

describe("stripPage fails closed", () => {
  it("strips a plain page and passes the page check", () => {
    const { page, svg } = twoLines([]);
    const out = stripPage(svg, page, new Map([[0, 5]]));
    expect(out.removed).toEqual([5]);
    expect(glyphLines(out.svg)).toEqual([glyph(70000, 115000)]);
    expect(checkPageSvg(out.svg)).toBe(true);
  });

  it("draws whole when a removed word's line is not at the word's place, colour or count", () => {
    const { page } = twoLines([]);
    const shifted = [...HEAD, glyph(70010, 100000), glyph(70000, 115000), "</svg>", ""].join("\n");
    expect(stripPage(shifted, page, new Map([[0, 5]])).removed).toBeNull();
    const red = [...HEAD, glyph(70000, 100000, "ff0000"), glyph(70000, 115000), "</svg>", ""].join(
      "\n",
    );
    expect(stripPage(red, page, new Map([[0, 5]])).removed).toBeNull();
    const short = [...HEAD, glyph(70000, 115000), "</svg>", ""].join("\n");
    expect(stripPage(short, page, new Map([[0, 5]])).removed).toBeNull();
    const empty = [...HEAD, '<g fill="#000000"></g>', glyph(70000, 115000), "</svg>", ""].join(
      "\n",
    );
    expect(stripPage(empty, page, new Map([[0, 5]])).removed).toBeNull();
  });

  it("removes an underline inside a left-out block's link, gap rect included, and keeps a kept block's", () => {
    const box = { x: 70000, y: 89000, w: 40000, h: 14000 };
    const under = { x: 70000, y: 101050, w: 15000, h: 525 };
    const gap = { x: 85000, y: 101050, w: 2730, h: 525 };
    const marks: RecordPage["marks"] = [
      { kind: "link", ...box },
      { kind: "rect", ...under, colour: "000000", comment: false },
      { kind: "rect", ...gap, colour: "000000", comment: false },
    ];
    const { page, svg } = twoLines(marks, [
      rect(under.x, under.y, under.w, under.h, "000000"),
      rect(gap.x, gap.y, gap.w, gap.h, "000000"),
    ]);
    const gone = stripPage(svg, page, new Map([[0, 5]]));
    expect(gone.removed).toEqual([5]);
    expect(rectLines(gone.svg)).toHaveLength(0);
    // The other block left out: the first's underline stays.
    expect(rectLines(stripPage(svg, page, new Map([[1, 6]])).svg)).toHaveLength(2);
  });

  it("draws whole for a strike-through or a :mark it cannot classify", () => {
    const strike = { x: 70000, y: 96619, w: 20000, h: 525 };
    const { page, svg } = twoLines(
      [{ kind: "rect", ...strike, colour: "000000", comment: false }],
      [rect(strike.x, strike.y, strike.w, strike.h, "000000")],
    );
    expect(stripPage(svg, page, new Map([[0, 5]])).removed).toBeNull();
    const mark = { x: 70000, y: 89000, w: 20000, h: 14000 };
    const marked = twoLines(
      [{ kind: "rect", ...mark, colour: "ffe98a", comment: false }],
      [rect(mark.x, mark.y, mark.w, mark.h, "ffe98a")],
    );
    expect(stripPage(marked.svg, marked.page, new Map([[0, 5]])).removed).toBeNull();
  });

  it("draws whole for a box over a left-out line's text that no rule places", () => {
    // Half a size tall, over the first line's glyphs: neither a highlight nor a line.
    const box = { x: 70000, y: 95000, w: 20000, h: 5000 };
    const { page, svg } = twoLines(
      [{ kind: "rect", ...box, colour: "ffe98a", comment: true }],
      [rect(box.x, box.y, box.w, box.h, "ffe98a")],
    );
    expect(stripPage(svg, page, new Map([[0, 5]])).removed).toBeNull();
    // A box over the glyphs' tops, its bottom most of a size above the baseline.
    const tops = { x: 70000, y: 90000, w: 20000, h: 3000 };
    const high = twoLines(
      [{ kind: "rect", ...tops, colour: "ffe98a", comment: true }],
      [rect(tops.x, tops.y, tops.w, tops.h, "ffe98a")],
    );
    expect(stripPage(high.svg, high.page, new Map([[0, 5]])).removed).toBeNull();
    // The same box beside the text (a quote's bar) or under it (a rule) stays.
    for (const keep of [
      { x: 60000, y: 90000, w: 2000, h: 12000 },
      { x: 70000, y: 104000, w: 200000, h: 500 },
    ]) {
      const kept = twoLines(
        [{ kind: "rect", ...keep, colour: "999999", comment: false }],
        [rect(keep.x, keep.y, keep.w, keep.h, "999999")],
      );
      const out = stripPage(kept.svg, kept.page, new Map([[0, 5]]));
      expect(out.removed).toEqual([5]);
      expect(rectLines(out.svg)).toHaveLength(1);
    }
  });

  it("draws whole for a strike-through or highlight inside a left-out block's link", () => {
    const box = { x: 70000, y: 89000, w: 40000, h: 14000 };
    for (const inner of [
      { x: 70000, y: 96600, w: 15000, h: 525 },
      { x: 70000, y: 90000, w: 15000, h: 12000 },
    ]) {
      const { page, svg } = twoLines(
        [
          { kind: "link", ...box },
          { kind: "rect", ...inner, colour: "000000", comment: false },
        ],
        [rect(inner.x, inner.y, inner.w, inner.h, "000000")],
      );
      expect(stripPage(svg, page, new Map([[0, 5]])).removed).toBeNull();
    }
  });

  it("judges a rect inside a kept block's link against a left-out line it reaches", () => {
    // The first line is kept and its link box reaches down to, but not over,
    // the second line's baseline; inside it, a box over the second line's
    // glyphs, which is left out.
    const link = { x: 70000, y: 89000, w: 40000, h: 20000 };
    const box = { x: 70000, y: 105000, w: 10000, h: 4000 };
    const { page, svg } = twoLines(
      [
        { kind: "link", ...link },
        { kind: "rect", ...box, colour: "ffe98a", comment: false },
      ],
      [rect(box.x, box.y, box.w, box.h, "ffe98a")],
    );
    expect(stripPage(svg, page, new Map([[1, 6]])).removed).toBeNull();
  });

  it("removes a padded file comment's highlight with its block, never keeping it as a background", () => {
    const hl = { x: 60000, y: 90000, w: 30000, h: 12000 };
    const { page, svg } = twoLines(
      [{ kind: "rect", ...hl, colour: "ffe98a", comment: true }],
      [rect(hl.x, hl.y, hl.w, hl.h, "ffe98a")],
    );
    const out = stripPage(svg, page, new Map([[0, 5]]));
    expect(out.removed).toEqual([5]);
    expect(rectLines(out.svg)).toHaveLength(0);
  });

  it("draws whole when the page's marks could not be read", () => {
    const { page, svg } = twoLines(null);
    expect(stripPage(svg, page, new Map([[0, 5]])).removed).toBeNull();
    expect(stripPage(svg, page, new Map()).removed).toEqual([]);
  });

  it("never credits a kept line's highlight to a left-out one, nested lines included", () => {
    // A highlight tall enough to cover both baselines has two owners: whole.
    const both = { x: 70000, y: 99000, w: 20000, h: 17000 };
    const { page, svg } = twoLines(
      [{ kind: "rect", ...both, colour: "ffe98a", comment: true }],
      [rect(both.x, both.y, both.w, both.h, "ffe98a")],
    );
    expect(stripPage(svg, page, new Map([[0, 5]])).removed).toBeNull();
    // The second line is a list item (block 0 here: never a left-out run), so
    // its highlight is kept even when it reaches the first's baseline.
    page.runs[1] = { ...page.runs[1], block: 0 };
    expect(stripPage(svg, page, new Map([[0, 5]])).removed).toBeNull();
    expect(rectLines(stripPage(svg, page, new Map()).svg)).toHaveLength(1);
  });

  it("keeps a padded background behind a left-out block's lines", () => {
    const bg = { x: 60000, y: 88000, w: 200000, h: 30000 };
    const { page, svg } = twoLines(
      [{ kind: "rect", ...bg, colour: "eef5f2", comment: false }],
      [rect(bg.x, bg.y, bg.w, bg.h, "eef5f2")],
    );
    const out = stripPage(
      svg,
      page,
      new Map([
        [0, 5],
        [1, 6],
      ]),
    );
    expect(out.removed).toEqual([5, 6]);
    expect(rectLines(out.svg)).toHaveLength(1);
  });
});

describe("stripPage cost", () => {
  it("strips a page at the hit cap, with thousands of backgrounds, inside its budget", () => {
    const N = 20_000;
    const runs = Array.from({ length: N }, (_, i) => run(i + 1, 10_000 + i * 12_000, [70_000]));
    const marks: RecordPage["marks"] = Array.from({ length: 5_000 }, (_, i) => ({
      kind: "rect" as const,
      // Padded backgrounds, each behind a few lines: every one is looked at.
      x: 60_000,
      y: 8_000 + i * 48_000,
      w: 200_000,
      h: 30_000,
      colour: "eef5f2",
      comment: false,
    }));
    const svg = [
      ...HEAD,
      ...marks.map((m) => rect(m.x, m.y, m.w, m.h, "eef5f2")),
      ...runs.map((r) => glyph(70_000, r.baseline)),
      "</svg>",
      "",
    ].join("\n");
    const page: RecordPage = { width: 595276, height: 841890, runs, marks };
    const left = new Map(runs.filter((_, i) => i % 2 === 0).map((_, k) => [k * 2, k]));
    const out = stripPage(svg, page, left);
    expect(out.removed).not.toBeNull();
    expect(rectLines(out.svg)).toHaveLength(5_000);
  });

  it("names the removed blocks in linear time, every one of 20,000 left out", () => {
    const N = 20_000;
    const runs = Array.from({ length: N }, (_, i) => run(i + 1, 10_000 + i * 12_000, [70_000]));
    const svg = [...HEAD, ...runs.map((r) => glyph(70_000, r.baseline)), "</svg>", ""].join("\n");
    const page: RecordPage = { width: 595276, height: 841890, runs, marks: [] };
    const t0 = performance.now();
    const out = stripPage(svg, page, new Map(runs.map((_, k) => [k, k])));
    expect(out.removed).toHaveLength(N);
    expect(performance.now() - t0).toBeLessThan(3_000);
  });

  it("draws whole, quickly, when one huge line widens every box's window", () => {
    // One 2,000 pt kept line, then 20,000 small kept lines each under a
    // highlight, and one small left-out line: without the budget every
    // highlight scans every line (rects × lines).
    const N = 20_000;
    const runs = [
      { ...run(1, 2_000_000, [70_000]), size: 2_000_000 },
      ...Array.from({ length: N }, (_, i) => run(i + 2, 2_010_000 + i * 12_000, [70_000])),
    ];
    const marks: RecordPage["marks"] = runs.slice(1).map((r) => ({
      kind: "rect" as const,
      x: 70_000,
      y: r.baseline - 9_000,
      w: 20_000,
      h: 12_000,
      colour: "ffe98a",
      comment: true,
    }));
    const svg = [
      ...HEAD,
      ...marks.map((m) => rect(m.x, m.y, m.w, m.h, "ffe98a")),
      ...runs.map((r) => glyph(70_000, r.baseline)),
      "</svg>",
      "",
    ].join("\n");
    const page: RecordPage = { width: 595276, height: 841890, runs, marks };
    const t0 = performance.now();
    expect(stripPage(svg, page, new Map([[N, 9]])).removed).toBeNull();
    // The same page with a normal first line strips: the budget, not the page, refused.
    runs[0] = { ...runs[0], size: 10_500 };
    expect(stripPage(svg, page, new Map([[N, 9]])).removed).toEqual([9]);
    // Generous for a loaded runner: the unbudgeted pass took about 8 s here.
    expect(performance.now() - t0).toBeLessThan(3_000);
  });
});

describe("blockedOwners: the blocks a page can't be drawn without, known before it is drawn", () => {
  const both = new Map([
    [0, 5],
    [1, 6],
  ]);
  const subsets = [new Map([[0, 5]]), new Map([[1, 6]]), both];
  /** A page whose blocked set is empty strips whole for no subset of it. */
  function agrees(page: RecordPage, svg: string, left: Map<number, number>) {
    const blocked = blockedOwners(page, left);
    for (const sub of subsets) {
      const asked = new Map([...sub].filter(([, o]) => !blocked.has(o)));
      if (asked.size === 0) continue;
      expect(stripPage(svg, page, asked).removed, JSON.stringify([...asked])).not.toBeNull();
    }
    return blocked;
  }

  it("names nothing on a plain page", () => {
    const { page, svg } = twoLines([]);
    expect([...agrees(page, svg, both)]).toEqual([]);
  });

  it("names a block with a strike-through or a :mark, and only it", () => {
    const strike = { x: 70000, y: 96619, w: 20000, h: 525 };
    const s = twoLines(
      [{ kind: "rect", ...strike, colour: "000000", comment: false }],
      [rect(strike.x, strike.y, strike.w, strike.h, "000000")],
    );
    expect([...agrees(s.page, s.svg, both)]).toEqual([5]);
    const mark = { x: 70000, y: 89000, w: 20000, h: 14000 };
    const m = twoLines(
      [{ kind: "rect", ...mark, colour: "ffe98a", comment: false }],
      [rect(mark.x, mark.y, mark.w, mark.h, "ffe98a")],
    );
    expect([...agrees(m.page, m.svg, both)]).toEqual([5]);
  });

  it("names both blocks of a rect they share, and a left-out block sharing one with a kept block", () => {
    const span = { x: 70000, y: 99000, w: 20000, h: 17000 };
    const { page, svg } = twoLines(
      [{ kind: "rect", ...span, colour: "ffe98a", comment: false }],
      [rect(span.x, span.y, span.w, span.h, "ffe98a")],
    );
    expect([...agrees(page, svg, both)].sort()).toEqual([5, 6]);
    expect([...blockedOwners(page, new Map([[0, 5]]))]).toEqual([5]);
  });

  it("names the owners of the lines a box no line owns reaches over", () => {
    const box = { x: 70000, y: 95000, w: 20000, h: 5000 };
    const { page, svg } = twoLines(
      [{ kind: "rect", ...box, colour: "ffe98a", comment: true }],
      [rect(box.x, box.y, box.w, box.h, "ffe98a")],
    );
    expect([...agrees(page, svg, both)]).toEqual([5]);
  });

  it("keeps a link's underline and a file comment's highlight editable", () => {
    const box = { x: 70000, y: 89000, w: 40000, h: 14000 };
    const under = { x: 70000, y: 101050, w: 15000, h: 525 };
    const { page, svg } = twoLines(
      [
        { kind: "link", ...box },
        { kind: "rect", ...under, colour: "000000", comment: false },
      ],
      [rect(under.x, under.y, under.w, under.h, "000000")],
    );
    expect([...agrees(page, svg, both)]).toEqual([]);
    const hl = { x: 60000, y: 90000, w: 30000, h: 12000 };
    const c = twoLines(
      [{ kind: "rect", ...hl, colour: "ffe98a", comment: true }],
      [rect(hl.x, hl.y, hl.w, hl.h, "ffe98a")],
    );
    expect([...agrees(c.page, c.svg, both)]).toEqual([]);
  });

  it("names a block whose run or dropped rect is not opaque", () => {
    const { page } = twoLines([]);
    page.runs[1].colour = "00000080";
    expect([...blockedOwners(page, both)]).toEqual([6]);
    const hl = { x: 60000, y: 90000, w: 30000, h: 12000 };
    const c = twoLines([{ kind: "rect", ...hl, colour: "ffe98a80", comment: true }]);
    expect([...blockedOwners(c.page, both)]).toEqual([5]);
  });

  it("names every left-out block once the document's budget is spent", () => {
    const hl = { x: 60000, y: 90000, w: 30000, h: 12000 };
    const { page } = twoLines([{ kind: "rect", ...hl, colour: "ffe98a", comment: true }]);
    const spent = new StripBudget(0);
    expect([...blockedOwners(page, both, spent)].sort()).toEqual([5, 6]);
    expect([...blockedOwners(page, both, new StripBudget(STRIP_BUDGET))]).toEqual([]);
  });

  it("names every block on a page whose marks could not be read", () => {
    const { page } = twoLines(null);
    expect([...blockedOwners(page, both)].sort()).toEqual([5, 6]);
    expect([...blockedOwners(page, new Map())]).toEqual([]);
  });

  it("the worker withholds a blocked block's runs on every page (the everyday plan's strike-through)", () => {
    const path = "tests/fixtures/pmd-samples/7-everyday-plan.pmd";
    const { layout, runs } = laidOut(path);
    // The struck paragraph is withheld, and only what shares its fate with it.
    const doc = new Y.Doc();
    mdastToYDoc(doc, loadPmd(readFileSync(path, "utf8")).tree);
    const texts = editorBlocks(doc).texts.filter((t) => t !== null);
    const struck = texts.find((t) => t.text.includes("try again"));
    expect(struck).toBeDefined();
    const kept = new Set(runs.blocks.map((b) => b.digest));
    expect(kept.has(struck!.digest)).toBe(false);
    expect(runs.blocks.length).toBeGreaterThan(texts.length / 2);
    for (let n = 0; n < layout.info.pages; n++) {
      const out = stripPage(layout.page(n), runs.pages[n], leftOn(runs, n));
      expect(out.removed, `page ${n}`).not.toBeNull();
    }
  });
});

describe("a list marker owns no rect, and a thin rect left of a line is not its", () => {
  /** A numbered item: its marker at 60 pt, its text at 70 pt, on one baseline; a paragraph below. */
  function item(marks: RecordPage["marks"], extra: string[] = []) {
    const page: RecordPage = {
      width: 595276,
      height: 841890,
      runs: [run(-1, 100000, [60000]), run(1, 100000, [70000]), run(3, 115000, [70000])],
      marks,
    };
    // What `runsOf` gives the strip check for a `block -1` run.
    Object.assign(page.runs[0], { marker: true });
    const svg = [
      ...HEAD,
      ...extra,
      glyph(60000, 100000),
      glyph(70000, 100000),
      glyph(70000, 115000),
      "</svg>",
      "",
    ].join("\n");
    return { page, svg };
  }
  // The item's text is word 1 (the marker is word 0), the paragraph word 2.
  const left = new Map([
    [1, 5],
    [2, 6],
  ]);

  it("keeps an item editable with a link on its first line, and strips the underline with it", () => {
    const box = { x: 70000, y: 89000, w: 40000, h: 14000 };
    const under = { x: 70000, y: 101050, w: 15000, h: 525 };
    const { page, svg } = item(
      [
        { kind: "link", ...box },
        { kind: "rect", ...under, colour: "000000", comment: false },
      ],
      [rect(under.x, under.y, under.w, under.h, "000000")],
    );
    expect([...blockedOwners(page, left)]).toEqual([]);
    const out = stripPage(svg, page, left);
    expect(out.removed).toEqual([5, 6]);
    expect(rectLines(out.svg)).toEqual([]);
    expect(glyphLines(out.svg)).toEqual([glyph(60000, 100000)]);
  });

  it("keeps an item editable with a file comment's highlight on its first line", () => {
    const hl = { x: 69000, y: 91000, w: 20000, h: 11000 };
    const { page } = item([{ kind: "rect", ...hl, colour: "ffe98a", comment: true }]);
    expect([...blockedOwners(page, left)]).toEqual([]);
  });

  it("still names an item for a strike-through on its own text", () => {
    const strike = { x: 70000, y: 96619, w: 20000, h: 525 };
    const { page } = item([{ kind: "rect", ...strike, colour: "000000", comment: false }]);
    expect([...blockedOwners(page, left)]).toEqual([5]);
  });

  it("keeps a thin rect wholly left of a line's first word out of its owners", () => {
    // A box's bottom edge beside the paragraph (a checkbox drawn in rects), not under its text.
    const edge = { x: 40000, y: 115500, w: 20000, h: 525 };
    const { page, svg } = item(
      [{ kind: "rect", ...edge, colour: "000000", comment: false }],
      [rect(edge.x, edge.y, edge.w, edge.h, "000000")],
    );
    expect([...blockedOwners(page, left)]).toEqual([]);
    const out = stripPage(svg, page, left);
    expect(out.removed).toEqual([5, 6]);
    expect(rectLines(out.svg)).toEqual([rect(edge.x, edge.y, edge.w, edge.h, "000000")]);
  });

  it("still names a block for a thin rect that reaches under its first word", () => {
    const under = { x: 65000, y: 115500, w: 10000, h: 525 };
    const { page } = item([{ kind: "rect", ...under, colour: "000000", comment: false }]);
    expect([...blockedOwners(page, left)]).toEqual([6]);
  });
});
