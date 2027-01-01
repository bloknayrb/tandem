/**
 * A .pmd's sheet sits straight on the editor's ground, with no backing of its
 * own behind it (Bryan, 2026-12-31: "do we need a background behind the
 * document background?"). A page break band shows that same ground across the
 * sheet (the scroller's `--tandem-editor-ground`, accent-tinted while a file is
 * dragged over it) and draws each sheet's edge, since the ground and the paper
 * are near the same shade in several themes; the page-editing mode's white page
 * boxes carry the theme's page edge, since no darker backing frames them.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { bundledCssFiles, cssRulesBySelector, stripCssComments } from "../helpers/css-source.js";

const root = path.resolve(__dirname, "../..");
const read = (p: string) => readFileSync(path.join(root, p), "utf8");
const rules = cssRulesBySelector(stripCssComments(read("src/client/editor/editor.css")));

/** Every rule naming `selector`, grouped or nested included. */
function rulesFor(selector: string) {
  const found = rules.filter((r) => r.fullSelectors.includes(selector));
  expect(found.length, selector).toBeGreaterThan(0);
  return found;
}

const BANDS = [
  ".tandem-paged .tandem-editor .pmd-page-break:not(.pmd-reveal)",
  ".tandem-paged .tandem-editor .pmd-sheet-gap",
];

describe("the .pmd sheet's ground", () => {
  it("no rule gives the paged root a background of its own", () => {
    for (const r of rulesFor(".tandem-paged")) expect(r.body).not.toMatch(/background/);
  });

  it.each(BANDS)("%s shows the scroller's ground and draws the sheets' edges", (selector) => {
    const body = rulesFor(selector)
      .map((r) => r.body)
      .join("; ");
    expect(body).toMatch(/background: var\(--tandem-editor-ground, var\(--tandem-bg\)\)/);
    expect(body).toMatch(/border-block: 1px solid var\(--tandem-border-strong\)/);
  });

  it("the scroller names its ground for the bands", () => {
    expect(read("src/client/App.svelte")).toMatch(
      /--tandem-editor-ground: \$\{[^}]*\}; background: var\(--tandem-editor-ground\);/,
    );
  });

  it("the backing's token is gone from the app", () => {
    const files = [
      ...bundledCssFiles(path.join(root, "src/client")),
      path.join(root, "index.html"),
    ];
    for (const file of files)
      expect(readFileSync(file, "utf8"), file).not.toContain("--tandem-page-bg");
  });

  it("page-editing mode's page boxes keep the theme's page edge", () => {
    expect(read("src/client/editor/pmd-page-edit/underlay.ts")).toContain(
      "box-shadow:var(--tandem-page-shadow)",
    );
  });
});
