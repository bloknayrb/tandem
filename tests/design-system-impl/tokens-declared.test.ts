import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

/**
 * A `var(--tandem-x)` that nothing declares is no error anywhere: the whole
 * declaration is dropped, and a hover or a round corner is quietly missing.
 */

const ROOT = join(import.meta.dirname, "..", "..");
const sources = ["index.html", ...globSync("src/**/*.{css,svelte,ts,html}", { cwd: ROOT })].map(
  (file) => ({ file, text: readFileSync(join(ROOT, file), "utf-8") }),
);

const TOKEN = "--tandem-[a-z0-9-]+";
/** In a stylesheet, as a `style:` directive, or as a name that a script sets. */
const DECLARED = new RegExp(`(${TOKEN})\\s*:|style:(${TOKEN})|["'\`](${TOKEN})["'\`]`, "g");
/** With or without a fallback: one that always falls back is a name for nothing. */
const USED = new RegExp(`var\\(\\s*(${TOKEN})\\s*[,)]`, "g");

it("every token that is used is declared", () => {
  const declared = new Set<string>();
  for (const { text } of sources) {
    for (const [, a, b, c] of text.matchAll(DECLARED)) declared.add(a ?? b ?? c);
  }
  expect(declared.size).toBeGreaterThan(50);
  const unknown = sources.flatMap(({ file, text }) =>
    [...text.matchAll(USED)].filter(([, t]) => !declared.has(t)).map(([, t]) => `${file}: ${t}`),
  );
  expect([...new Set(unknown)]).toEqual([]);
});
