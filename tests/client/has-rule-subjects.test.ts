import path from "node:path";
import { describe, expect, it } from "vitest";
import { bundledCssFiles, cssRulesBySelector, styleBlocks } from "../helpers/css-source";

/**
 * No rule may style "any element" that follows a `:has()` match.
 *
 * With `.x:has(> .y) > :not(.y)` in the sheet, Chromium can't tell which added
 * elements the rule is about, so each key typed restyles the whole document,
 * whatever the theme and whether or not the rule matches. One such rule took a
 * key in a 297 KB file from 105 ms to 180 ms (1.6.0, before release). Name the
 * element's class, tag or attribute, or start from the sibling: `.y ~ *`.
 */

/** Splits on `separators` outside brackets, dropping empty parts. */
function splitTop(selector: string, separators: RegExp): string[] {
  const parts = [""];
  let depth = 0;
  for (const char of selector) {
    if (char === "(" || char === "[") depth++;
    if (char === ")" || char === "]") depth--;
    if (depth === 0 && separators.test(char)) parts.push("");
    else parts[parts.length - 1] += char;
  }
  return parts.filter((part) => part !== "");
}

/** Removes `:not(…)` and `:has(…)`, which name no class the element itself carries. */
function withoutNegations(compound: string): string {
  let out = "";
  let depth = 0;
  for (let i = 0; i < compound.length; i++) {
    if (depth > 0) {
      if (compound[i] === "(") depth++;
      if (compound[i] === ")") depth--;
    } else if (/^:(?:not|has)\(/.test(compound.slice(i))) {
      depth = 1;
      i += ":not(".length - 1;
    } else out += compound[i];
  }
  return out;
}

const namesNothing = (compound: string) =>
  !/[.#[]|:(?:is|where)\(|^[a-z]/i.test(withoutNegations(compound));

function anyElementAfterHas(selector: string): boolean {
  const compounds = splitTop(selector, /[\s>+~]/);
  const first = compounds.findIndex((compound) => compound.includes(":has("));
  return first !== -1 && compounds.slice(first + 1).some(namesNothing);
}

describe("rules that use :has()", () => {
  it("are told apart", () => {
    for (const bad of [
      ".card > div:has(> .row) > :not(.row)",
      ".card:has(.row) *",
      ".card:has(.row) > :hover",
      ".a:has(:is(.b, .c)) + :not(:has(.d))",
    ])
      expect(anyElementAfterHas(bad), bad).toBe(true);
    for (const good of [
      ".card > div > .row ~ *",
      ".card > :has(+ .row)",
      ".card:has(.row) > span:not(.x)",
      ".card:has(> .row) :is(.a, .b)",
      ".card > :not(.row)",
    ])
      expect(anyElementAfterHas(good), good).toBe(false);
  });

  it("name the element they style", () => {
    const root = path.join(__dirname, "../../src/client");
    const selectors = bundledCssFiles(root)
      .flatMap((file) => cssRulesBySelector(styleBlocks(file)))
      .flatMap((rule) => rule.fullSelectors)
      .map((selector) => selector.replace(/\s+/g, " "));
    expect(selectors.filter((selector) => selector.includes(":has(")).length).toBeGreaterThan(10);
    expect(selectors.filter(anyElementAfterHas)).toEqual([]);
  });
});
