/**
 * The vendored HarfBuzz module (`vendor/harfbuzz-subset/`) is read from disk
 * beside whichever bundle imports the font rebuild. Nothing in `src/` outside
 * the rebuild itself imports it yet; the change that first does must also
 * have tsup copy the module and the notices generator list it, or every
 * built app refuses each face with a layout table (`layout-unavailable`) and
 * ships HarfBuzz without its licence.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "../..");
const FONTS = path.join(ROOT, "src/server/file-io/pmd/fonts");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return p === FONTS ? [] : sources(p);
    return /\.(ts|svelte)$/.test(e.name) ? [p] : [];
  });
}

const IMPORTS_REBUILD =
  /(from\s+|import\s*\(\s*)["'][^"']*fonts\/(rebuild|hb-subset|layout)(\.[jt]s)?["']/;

describe("harfbuzz-subset packaging", () => {
  it("is copied and listed in the notices once anything ships the rebuild", () => {
    const importers = sources(path.join(ROOT, "src")).filter((f) =>
      IMPORTS_REBUILD.test(readFileSync(f, "utf8")),
    );
    if (importers.length === 0) return;
    const tsup = readFileSync(path.join(ROOT, "tsup.config.ts"), "utf8");
    const notices = readFileSync(
      path.join(ROOT, "scripts/third-party-notices/generate.mjs"),
      "utf8",
    );
    expect(tsup, `imported by ${importers.join(", ")}`).toContain("vendor/harfbuzz-subset");
    expect(notices, `imported by ${importers.join(", ")}`).toContain("harfbuzz-subset");
  });

  it("finds an importer when one exists", () => {
    expect(IMPORTS_REBUILD.test('import { rebuildFile } from "./pmd/fonts/rebuild.js";')).toBe(
      true,
    );
    expect(IMPORTS_REBUILD.test('import { x } from "../fonts/hb-subset";')).toBe(true);
    expect(IMPORTS_REBUILD.test('await import("./pmd/fonts/rebuild.js")')).toBe(true);
    expect(IMPORTS_REBUILD.test('import { rebuildFile } from "./fonts/rebuild.ts";')).toBe(true);
  });
});
