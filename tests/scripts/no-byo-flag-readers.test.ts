import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { BYO_MODELS_ENABLED } from "../../src/shared/constants.js";

/**
 * Local models have no off switch any more (ADR-039's amendment 2026-12-27,
 * the tech-debt plan's step C1). The code that ran with `BYO_MODELS_ENABLED`
 * false was deleted, together with the two server seams that carried the same
 * decision (`honourLocalPeriodRecords`, `localModelSettingsEnabled`).
 *
 * A reader that came back would be a second, untested configuration: code
 * behind `if (BYO_MODELS_ENABLED)` looks switchable and is not, and a mock of
 * the literal in a test would exercise a build that cannot ship. So nothing in
 * `src/`, `tests/`, `scripts/` or the root config files may name any of the
 * three, apart from the literal's own definition (kept until the follow-up
 * removes it) and this file.
 */
const ROOT = process.cwd();
// `[hH]onour…` with no word boundary, so the old test setter
// (`__setHonourLocalPeriodRecordsForTests`) is caught too.
const NAMES = /\bBYO_MODELS_ENABLED\b|[hH]onourLocalPeriodRecords|\blocalModelSettingsEnabled\b/;

const ALLOWED = new Set([
  // The definition, and its docblock saying it is no longer read.
  "src/shared/constants.ts",
  "tests/scripts/no-byo-flag-readers.test.ts",
  // A frozen copy of a cloud review's output, quoted text only.
  "tests/scripts/fixtures/claude-review-results.json",
]);

const SCANNED = /\.(ts|mts|cts|js|mjs|cjs|svelte|json|html|css|rs|toml|ya?ml|sh)$/;
const SKIPPED_DIRS = new Set(["node_modules", "dist", "target", "__snapshots__", ".git"]);

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return SKIPPED_DIRS.has(entry.name) ? [] : walk(full);
    return SCANNED.test(entry.name) ? [full] : [];
  });
}

/** Every scanned file: the four trees, plus the files at the repository root. */
function files(): string[] {
  const roots = ["src", "tests", "scripts", "src-tauri/src"].flatMap((d) => walk(join(ROOT, d)));
  const top = readdirSync(ROOT, { withFileTypes: true })
    .filter((entry) => entry.isFile() && SCANNED.test(entry.name))
    .map((entry) => join(ROOT, entry.name));
  return [...roots, ...top];
}

const rel = (file: string) => relative(ROOT, file).replace(/\\/g, "/");

describe("local models have no off switch (ADR-039, 2026-12-27)", () => {
  it("the literal is true for as long as it exists", () => {
    expect(BYO_MODELS_ENABLED).toBe(true);
  });

  it("its own file only defines it: one mention outside comments", () => {
    const code = readFileSync(join(ROOT, "src/shared/constants.ts"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/.*$/gm, "$1");
    expect(code.match(/\bBYO_MODELS_ENABLED\b/g)).toHaveLength(1);
  });

  it("nothing names the old switch or its two server seams", () => {
    const scanned = files();
    // The scan reaches the trees it claims to: a wrong root would pass empty.
    for (const anchor of [
      "src/server/index.ts",
      "src/client/App.svelte",
      "tests/e2e/helpers.ts",
      "playwright.config.ts",
      "index.html",
    ]) {
      expect(scanned.map(rel), anchor).toContain(anchor);
    }
    const naming = scanned
      .filter((file) => !ALLOWED.has(rel(file)))
      .filter((file) => NAMES.test(readFileSync(file, "utf8")))
      .map(rel)
      .sort();
    expect(naming).toEqual([]);
  });

  it("the pattern sees each name (positive control)", () => {
    for (const planted of [
      "if (BYO_MODELS_ENABLED) {",
      "import { honourLocalPeriodRecords } from",
      "localModelSettingsEnabled: () => true,",
      "__setHonourLocalPeriodRecordsForTests(false);",
    ]) {
      expect(planted).toMatch(NAMES);
    }
    expect("BYO_MODELS_ENABLED_X").not.toMatch(NAMES);
  });
});
