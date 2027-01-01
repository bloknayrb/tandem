/**
 * A .pmd's sheet sits straight on the editor's ground (`--tandem-bg`), with no
 * backing of its own behind it (Bryan, 2026-12-31: "do we need a background
 * behind the document background?"). A page break band paints that same
 * ground across the sheet, so it reads as the gap between two sheets, and the
 * page-editing mode's white page boxes carry the theme's page edge, since no
 * darker backing frames them any more.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "../..");
const read = (p: string) => readFileSync(path.join(root, p), "utf8");
const css = read("src/client/editor/editor.css");

/** The declarations of the rule whose selector is exactly `selector`. */
function rule(selector: string): string {
  const at = css.indexOf(`\n${selector} {`);
  expect(at, selector).toBeGreaterThanOrEqual(0);
  const open = css.indexOf("{", at);
  return css.slice(open + 1, css.indexOf("}", open));
}

describe("the .pmd sheet's ground", () => {
  it("the paged root paints no background of its own", () => {
    expect(rule(".tandem-paged")).not.toMatch(/background/);
  });

  it.each([
    ".tandem-paged .tandem-editor .pmd-page-break:not(.pmd-reveal)",
    ".tandem-paged .tandem-editor .pmd-sheet-gap",
  ])("%s shows the editor's ground across the sheet", (selector) => {
    expect(rule(selector)).toMatch(/background:\s*var\(--tandem-bg\);/);
  });

  it("the backing's token is gone from the app", () => {
    for (const file of ["index.html", "src/client/editor/editor.css"]) {
      expect(read(file), file).not.toContain("--tandem-page-bg");
    }
  });

  it("page-editing mode's page boxes keep the theme's page edge", () => {
    expect(read("src/client/editor/pmd-page-edit/underlay.ts")).toContain(
      "box-shadow:var(--tandem-page-shadow)",
    );
  });
});
