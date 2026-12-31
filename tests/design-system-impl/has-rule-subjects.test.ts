import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  bundledCssFiles,
  cssRulesBySelector,
  neutralizeSvelteGlobal,
  styleBlocks,
} from "../helpers/css-source";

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

const compoundsOf = (selector: string) => splitTop(selector, /[\s>+~]/);

/**
 * Whether a compound names a class, id, attribute or tag the element itself has.
 * `:not()` and `:has()` never do; `:is()` and `:where()` do when each choice does.
 */
function namesElement(compound: string): boolean {
  let own = "";
  let named = false;
  for (let i = 0; i < compound.length; i++) {
    if (compound[i] !== "(") {
      own += compound[i];
      continue;
    }
    const start = i + 1;
    for (let depth = 1; depth > 0; ) {
      i++;
      if (compound[i] === "(") depth++;
      if (compound[i] === ")") depth--;
    }
    if (/:(?:is|where)$/.test(own))
      named ||= splitTop(compound.slice(start, i), /,/).every((choice) =>
        namesElement(compoundsOf(choice).at(-1) ?? ""),
      );
  }
  return named || /[.#[]|^[a-z]/i.test(own);
}

function anyElementAfterHas(selector: string): boolean {
  const compounds = compoundsOf(selector);
  const first = compounds.findIndex((compound) => compound.includes(":has("));
  return first !== -1 && compounds.slice(first + 1).some((compound) => !namesElement(compound));
}

describe("rules that use :has()", () => {
  it("are told apart", () => {
    for (const bad of [
      ".card > div:has(> .row) > :not(.row)",
      ".card:has(.row) *",
      ".card:has(.row) > :hover",
      ".a:has(:is(.b, .c)) + :not(:has(.d))",
      ".card:has(.row) > :where(:not(.row))",
      ".card:has(.row) > :is(.a, *)",
      neutralizeSvelteGlobal(".a :global(.b:has(> .c) > :not(.c))"),
    ])
      expect(anyElementAfterHas(bad), bad).toBe(true);
    for (const good of [
      ".card > div > .row ~ *",
      ".card > :has(+ .row)",
      ".card:has(.row) > span:not(.x)",
      ".card:has(> .row) :is(.a, .b)",
      ".card:has(> .row) > :where(.x > .a):hover",
      ".card > :not(.row)",
    ])
      expect(anyElementAfterHas(good), good).toBe(false);
  });

  it("name the element they style", () => {
    const root = path.join(__dirname, "../../src/client");
    const selectors = bundledCssFiles(root)
      .flatMap((file) => cssRulesBySelector(neutralizeSvelteGlobal(styleBlocks(file))))
      .flatMap((rule) => rule.fullSelectors)
      .map((selector) => selector.replace(/\s+/g, " "));
    expect(selectors.filter((selector) => selector.includes(":has(")).length).toBeGreaterThan(10);
    expect(selectors.filter(anyElementAfterHas)).toEqual([]);
  });
});
