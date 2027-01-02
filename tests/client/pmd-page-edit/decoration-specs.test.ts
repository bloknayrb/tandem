import { describe, expect, it } from "vitest";
import { prefixOf } from "../../../src/client/editor/pmd-page-edit/block-ids.js";
import {
  blockSpecs,
  PE_BREAK,
  PE_MARK,
  PE_RUN,
  PE_ZERO,
} from "../../../src/client/editor/pmd-page-edit/decoration-specs.js";
import {
  baseSheetText,
  colourSheetText,
  flowSheetText,
  layoutColours,
  layoutColoursByPage,
  pageSheetText,
} from "../../../src/client/editor/pmd-page-edit/page-sheet.js";
import { CSS_ALLOWED, CSS_FORBIDDEN, childRule } from "../../../src/shared/pmd/page-css.js";
import { blockModel, type ModelBlock, type WireRun } from "../../../src/shared/pmd/page-model.js";

const wire = (
  page: number,
  baseline: number,
  words: [number, number, number][],
  face = 0,
): WireRun => ({
  page,
  baseline,
  face,
  size: 10_500,
  colour: "000000",
  features: [],
  lang: null,
  words: words.map(([o, l, x]) => [o, l, x, 0]),
});

// "ab cd" on one line, "ef" on the next, all one run.
const text = "ab cd ef";
const model = blockModel(text, [
  wire(0, 10_000, [
    [0, 2, 0],
    [3, 2, 9_000],
  ]),
  wire(0, 22_000, [[6, 2, 0]]),
])!;

/** A layout of these models, for their prefixes. */
function lay(models: Map<number, ModelBlock>) {
  return { models, blocks: [...models.keys()].map((o) => ({ ordinal: o, digest: `d${o}` })) };
}

describe("blockSpecs", () => {
  const specs = blockSpecs(model, "pmd-pe-x3", 10);

  it("sets a run's language as the run decoration's lang, and nothing else does", () => {
    const fr = blockModel(text, [
      {
        ...wire(0, 10_000, [
          [0, 2, 0],
          [3, 2, 9_000],
        ]),
        lang: "fr-CA",
      },
      wire(0, 22_000, [[6, 2, 0]]),
    ])!;
    const langs = blockSpecs(fr, "pmd-pe-x3", 10).flatMap((s) =>
      s.type === "inline" && s.lang ? [[s.kind, s.lang]] : [],
    );
    expect(langs).toEqual([["run", "fr-CA"]]);
    expect(specs.some((s) => s.type === "inline" && s.lang)).toBe(false);
  });

  it("puts no node decoration on the block (the base sheet's default rule draws it)", () => {
    expect(specs.some((s) => s.type === "node")).toBe(false);
  });

  it("puts the gap on the gap's own character, one past the node start", () => {
    expect(specs).toContainEqual(
      expect.objectContaining({
        type: "inline",
        from: 13,
        to: 14,
        classes: ["pmd-pe-x3-g0-0"],
        kind: "gap",
      }),
    );
  });

  it("draws the break space with no width and a spacer and mark before the second line", () => {
    expect(specs).toContainEqual(expect.objectContaining({ from: 16, to: 17, classes: [PE_ZERO] }));
    expect(specs).toContainEqual(
      expect.objectContaining({
        type: "widget",
        at: 17,
        side: -2,
        classes: [PE_BREAK, "pmd-pe-x3-s1"],
      }),
    );
    expect(specs).toContainEqual(
      expect.objectContaining({
        type: "widget",
        at: 17,
        side: -1,
        classes: [PE_MARK, "pmd-pe-x3-m1"],
      }),
    );
  });

  it("gives runs an inclusive end and nothing else one", () => {
    for (const s of specs)
      if (s.type === "inline") expect(s.inclusiveEnd).toBe(s.classes.includes(PE_RUN));
  });
});

describe("page sheets (rule 9)", () => {
  const family = `pmd-${"b".repeat(59)}`;
  const sheet = pageSheetText([
    {
      prefix: "pe3",
      runs: model.runs,
      families: [family, family],
      gaps: new Map([["pe3-g0-0", 1.5]]),
      margins: new Map([["pe3-l0", 72]]),
    },
  ]);

  it("keeps a flowing block's fonts and writes it no lengths", () => {
    const flow = flowSheetText([{ prefix: "pe3", runs: model.runs, families: [family, family] }]);
    expect(flow).toContain(".pe3-r0{");
    expect(flow).toContain(family);
    expect(flow).not.toMatch(/margin|letter-spacing|height|width/);
    expect(() =>
      flowSheetText([{ prefix: "pe3", runs: model.runs, families: [family] }]),
    ).toThrow();
  });

  it("keeps colour in its own sheet: the file's when drawn, black with the run's alpha when not", () => {
    expect(sheet).not.toContain("color:");
    const drawn = colourSheetText([{ prefix: "pe3", runs: model.runs, drawn: true }]);
    const plain = colourSheetText([{ prefix: "pe3", runs: model.runs, drawn: false }]);
    expect(drawn).toContain(`.pmd-pe-on .pe3-r0{color:#${model.runs[0].colour}}`);
    expect(plain).toContain(`.pmd-pe-on .pe3-r0{color:#000000${model.runs[0].colour.slice(6)}}`);
    expect(plain.match(/color:/g)).toHaveLength(model.runs.length);
  });

  it("a flowing block keeps the file's colour only while the page after its lines is drawn too", () => {
    // Its lines are on page 0; grown, it may reach page 1.
    const red = blockModel("ab", [{ ...wire(0, 10_000, [[0, 2, 0]]), colour: "ff0000" }])!;
    const models = lay(new Map([[3, red]]));
    const families = new Map([[3, []]]);
    const colour = "color:#ff0000";
    const page0 = (n: number) => n === 0;
    expect(layoutColours(models, families, new Set(), page0, 4)).toContain(colour);
    const flowing = new Set([prefixOf(models, 3) as string]);
    expect(layoutColours(models, families, flowing, page0, 4)).not.toContain(colour);
    expect(layoutColours(models, families, flowing, (n) => n < 2, 4)).toContain(colour);
    // The last page has no page after it.
    expect(layoutColours(models, families, flowing, page0, 1)).toContain(colour);
  });

  it("files each block's colours in its first page's sheet, so a page drawn rewrites only its own", () => {
    // Block 3 on pages 1 and 2, block 4 on page 2.
    const across = blockModel("ab cd", [
      { ...wire(1, 10_000, [[0, 2, 0]]), colour: "ff0000" },
      { ...wire(2, 10_000, [[3, 2, 0]]), colour: "00ff00" },
    ])!;
    const two = blockModel("ef", [{ ...wire(2, 30_000, [[0, 2, 0]]), colour: "0000ff" }])!;
    const models = lay(
      new Map([
        [3, across],
        [4, two],
      ]),
    );
    const p3 = prefixOf(models, 3);
    const families = new Map([
      [3, []],
      [4, []],
    ]);
    const before = layoutColoursByPage(models, families, new Set(), (n) => n === 1, 4);
    expect([...before.keys()]).toEqual([1, 2]);
    expect(before.get(1)).toContain(`.${p3}-r0{`);
    expect(before.get(1)).toContain(`.${p3}-r1{`);
    expect(before.get(2)).not.toContain(`.${p3}-`);
    // Page 2 drawn: block 3 (it starts on page 1) and block 4 both take the file's colours.
    const after = layoutColoursByPage(models, families, new Set(), (n) => n === 1 || n === 2, 4);
    expect(after.get(1)).toContain("color:#ff0000");
    expect(after.get(2)).toContain("color:#0000ff");
    // A block that changes nothing about page 2's blocks leaves its text as it was.
    const flowing = new Set([prefixOf(models, 3) as string]);
    const flowed = layoutColoursByPage(models, families, flowing, (n) => n === 1 || n === 2, 4);
    expect(flowed.get(2)).toBe(after.get(2));
    expect(flowed.get(1)).not.toBe(after.get(1));
    expect([...flowed.values()].join("\n")).toBe(
      layoutColours(models, families, flowing, (n) => n === 1 || n === 2, 4),
    );
  });

  it("names every class the specs use for a length but a spacer's (set on its element)", () => {
    for (const cls of ["pe3-r0", "pe3-r1", "pe3-g0-0", "pe3-l0"])
      expect(sheet).toContain(`.${cls}{`);
    expect(sheet).not.toMatch(/-s\d+\{|[;{]height:|margin-top/);
  });

  it("writes only allowed properties, and none forbidden", () => {
    const allowed = new Set(Object.values(CSS_ALLOWED).flat());
    for (const text of [sheet, baseSheetText()])
      for (const [, p] of text.matchAll(/[{;]([a-z-]+):/g)) {
        expect(allowed.has(p), p).toBe(true);
        for (const bad of CSS_FORBIDDEN) expect(p.includes(bad)).toBe(false);
      }
  });

  it("refuses an unchecked family or a missing one", () => {
    const b = {
      prefix: "pe3",
      runs: model.runs,
      gaps: new Map(),
      margins: new Map(),
    };
    expect(() => pageSheetText([{ ...b, families: ["Arial", "Arial"] }])).toThrow();
    expect(() => pageSheetText([{ ...b, families: [] }])).toThrow();
  });
});

describe("childRule (PR 4.5)", () => {
  it("names paired and collapsed blocks by what they hold and are not, from checked parts", () => {
    const base = baseSheetText();
    expect(base).toContain(
      ":is(.pmd-pe-on,.pmd-pe-on :where(ul,ol,li,blockquote):not(:where(td,th) *))>:is(:has(.pmd-pe-brk)):not(.pmd-pe-flow,.pmd-pe-free,.ProseMirror-widget):not(:where(ul,ol,li,blockquote)){white-space:pre;line-height:0.5}",
    );
    expect(base).toContain(
      ":is(.pmd-pe-on,.pmd-pe-on :where(ul,ol,li,blockquote):not(:where(td,th) *))>:not(.pmd-pe-flow,.pmd-pe-free,.ProseMirror-widget,:has(.pmd-pe-brk)):not(:where(ul,ol,li,blockquote)){height:0;",
    );
    const decls: [string, string][] = [["line-height", "1"]];
    const bad = { classes: ["a b"], has: [] };
    expect(() => childRule("block", "pmd-pe-on", { not: bad }, decls)).toThrow();
    expect(() => childRule("block", "pmd-pe-on", {}, decls)).toThrow();
    expect(() =>
      childRule("block", "pmd-pe-on", { not: { classes: ["x"], has: [] } }, [["color", "red"]]),
    ).toThrow();
  });
});
