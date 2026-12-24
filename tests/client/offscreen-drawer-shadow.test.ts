/**
 * A drawer parked just outside the window (`translateX(-100%)`) must not carry
 * a shadow: the shadow still falls across the page beside it. Settings shipped
 * a grey band down its left edge below 860px that way.
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { stripCssComments } from "../helpers/css-source";

const CLIENT = path.resolve(__dirname, "../../src/client");

/** Innermost rules only, so a media query's own braces are never matched. */
function parkedRules(css: string): string[] {
  return (stripCssComments(css).match(/[^{};]*\{[^{}]*\}/g) ?? []).filter((rule) =>
    /transform:\s*translateX\(-?100%\)/.test(rule),
  );
}

const files = readdirSync(CLIENT, { recursive: true, encoding: "utf-8" })
  .filter((file) => /\.(svelte|css)$/.test(file))
  .map((file) => ({ file, rules: parkedRules(readFileSync(path.join(CLIENT, file), "utf-8")) }))
  .filter(({ rules }) => rules.length > 0);

describe("a drawer parked off-screen", () => {
  it("is found in the Settings sidebar, so the check below has something to read", () => {
    expect(files.map(({ file }) => path.basename(file))).toContain("SettingsSidebar.svelte");
  });

  it("casts no shadow onto the page while it is closed", () => {
    const shadowed = files.flatMap(({ file, rules }) =>
      rules.filter((rule) => /box-shadow:(?!\s*none)/.test(rule)).map(() => file),
    );
    expect(shadowed).toEqual([]);
  });
});
