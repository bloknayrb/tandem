import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  blockCss,
  breakCss,
  CSS_ALLOWED,
  CSS_FORBIDDEN,
  type CssKind,
  collapsedCss,
  columnCss,
  cssRule,
  type Declarations,
  faceCss,
  flowCss,
  frameCss,
  gapCss,
  marginCss,
  markCss,
  runColourCss,
  runCss,
  textPitchCss,
  zeroCss,
} from "../../src/shared/pmd/page-css.js";

const family = `pmd-${"a".repeat(59)}`;
const run = {
  face: 0,
  size: 10.5,
  colour: "112233",
  features: [["liga", 0]] as [string, number][],
  lang: null,
};

const built: Record<CssKind, Declarations[]> = {
  run: [
    runCss(run, family),
    faceCss(run, family),
    runCss({ ...run, features: [], colour: "11223344" }, family),
    runColourCss(run, true),
    runColourCss({ ...run, colour: "11223344" }, false),
  ],
  gap: [gapCss(-1.25), gapCss(3.015625)],
  zero: [zeroCss()],
  margin: [marginCss(-0.5), marginCss(72)],
  block: [blockCss()],
  break: [breakCss(0), breakCss(14.2)],
  mark: [markCss()],
  collapsed: [collapsedCss()],
  frame: [frameCss(816, 2160)],
  flow: [
    flowCss({ left: 96, width: 625, indent: 24, lineHeight: 20, lift: 2.5, drop: 0 }),
    columnCss({ left: 96, width: 625 }),
    textPitchCss({ lineHeight: 20, drop: 7.5, lift: 2.5 }),
  ],
};

describe("page CSS (ADR-063 rule 9)", () => {
  it("a typed block after another free one starts the gap less a pitch down (review 22)", () => {
    // Pitch 20 at size 10: lift 7.5. Gap 30: drop 30 - 7.5 - 5 = 17.5, after
    // 30 - 20 = 10, less the 17.5 the block before has below it.
    expect(textPitchCss({ lineHeight: 20, drop: 17.5, lift: 7.5 })).toContainEqual([
      "--pmd-pe-after",
      "-7.5px",
    ]);
    // A gap under a pitch never pulls it above the block before.
    expect(textPitchCss({ lineHeight: 20, drop: 5, lift: 7.5 })).toContainEqual([
      "--pmd-pe-after",
      "-5px",
    ]);
  });

  it("every kind sets only its allowed properties", () => {
    for (const [kind, sets] of Object.entries(built) as [CssKind, Declarations[]][])
      for (const decls of sets)
        for (const [p] of decls) expect(CSS_ALLOWED[kind], `${kind}: ${p}`).toContain(p);
  });

  it("no kind may move a box off its line", () => {
    for (const list of Object.values(CSS_ALLOWED))
      for (const p of list) for (const bad of CSS_FORBIDDEN) expect(p.includes(bad)).toBe(false);
  });

  it("only the block spacer, mark and collapsed block have height, and only zero-width boxes have width", () => {
    for (const [kind, list] of Object.entries(CSS_ALLOWED)) {
      if (list.includes("height")) expect(["break", "mark", "collapsed"]).toContain(kind);
      if (list.includes("width")) expect(["zero", "mark", "frame", "flow"]).toContain(kind);
    }
    expect(zeroCss()).toContainEqual(["width", "0"]);
    expect(markCss()).toContainEqual(["width", "0"]);
    expect(collapsedCss()).toContainEqual(["height", "0"]);
  });

  it("refuses values that did not come from a checked record", () => {
    // A heading or a bold or italic mark around the run cannot fake bold or italic.
    expect(runCss(run, family)).toEqual(
      expect.arrayContaining([
        ["font-weight", "400"],
        ["font-style", "normal"],
        ["font-synthesis", "none"],
      ]),
    );
    expect(() => runCss(run, "Arial")).toThrow();
    // The colour lives in its own sheet: black, with the run's alpha, on a page not drawn.
    expect(runCss(run, family).map(([p]) => p)).not.toContain("color");
    expect(runColourCss(run, true)).toEqual([["color", "#112233"]]);
    expect(runColourCss({ ...run, colour: "aabbcc80" }, false)).toEqual([["color", "#00000080"]]);
    expect(() => runColourCss({ ...run, colour: "red" }, true)).toThrow();
    expect(() => runCss({ ...run, colour: "red" }, family)).toThrow();
    expect(() => runCss({ ...run, features: [["li;a", 1]] }, family)).toThrow();
    expect(() => runCss({ ...run, features: [["liga", 70_000]] }, family)).toThrow();
    expect(() => gapCss(Number.NaN)).toThrow();
    expect(() => breakCss(-1)).toThrow();
    expect(() => cssRule("gap", "x}y", [])).toThrow();
    expect(() => frameCss(0, 10)).toThrow();
    expect(() => cssRule("gap", "ok", [["position", "absolute"]])).toThrow();
    expect(() => cssRule("gap", "ok", marginCss(1))).toThrow();
    expect(() => cssRule("gap", "ok", [["letter-spacing", "1px;position:absolute"]])).toThrow();
  });

  it("writes lengths fine enough for a 1/64 px grid", () => {
    expect(gapCss(1 / 64 / 1.25)).toEqual([["letter-spacing", "0.0125px"]]);
    expect(cssRule("gap", "p-g0-1", gapCss(2))).toBe(".p-g0-1{letter-spacing:2px}");
  });

  it("no shared or client pmd module writes a style directly (rule 9: every length goes through cssRule)", () => {
    const walk = (d: string): string[] =>
      readdirSync(d).flatMap((n) => {
        const p = join(d, n);
        return statSync(p).isDirectory() ? walk(p) : [p];
      });
    const utils = join("src", "client", "utils");
    const plugin = join("src", "client", "editor", "pmd-page-edit");
    const files = [
      ...walk(join("src", "shared", "pmd")),
      ...walk(plugin),
      ...readdirSync(utils)
        .filter((n) => n.startsWith("pmd-"))
        .map((n) => join(utils, n)),
    ];
    // Any style property, a whole style string, a style attribute or setProperty.
    const writes =
      /\.style\.[a-zA-Z]+\s*=(?!=)|\.style\.cssText|setAttribute\(\s*["'`]style|setProperty\(/;
    const writers = files.filter((f) => writes.test(readFileSync(f, "utf8")));
    // The plugin's three exceptions: the measuring boxes (fixed literals on
    // hidden throwaway elements), the underlay layer's placement (the page
    // drawings beneath the editor), and the spacers' heights, each on the
    // plugin's own widget element and only from `checkedDeclarations` over
    // `breakCss` (a stylesheet write per keystroke costs a walk of the whole
    // mode's DOM; PR 4.5).
    expect(writers.sort()).toEqual([
      join(plugin, "probes.ts"),
      join(plugin, "spacers.ts"),
      join(plugin, "underlay.ts"),
    ]);
    const spacers = readFileSync(join(plugin, "spacers.ts"), "utf8");
    expect(spacers.match(/setProperty\(/g)).toHaveLength(1);
    expect(spacers).toMatch(
      /for \(const \[p, v\] of checkedDeclarations\("break", breakCss\(height\)\)\) el\.style\.setProperty\(p, v\)/,
    );
  });
});
