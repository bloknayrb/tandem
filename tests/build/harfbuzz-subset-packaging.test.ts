/**
 * The vendored HarfBuzz module (`vendor/harfbuzz-subset/`) is read from disk
 * beside whichever bundle imports the font rebuild. Nothing in `src/` outside
 * the rebuild itself imports it yet; the change that first does must also
 * have tsup copy the module and the notices generator list it, or every
 * built app refuses each face with a layout table (`layout-unavailable`) and
 * ships HarfBuzz without its licence.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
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

  it("is reached only through the pages worker, whose bundle it is copied beside", () => {
    // A runtime import of the rebuild from any other bundle would resolve
    // `./harfbuzz-subset/` beside that bundle, where tsup copies nothing.
    const runtime = (f: string, target: RegExp) =>
      readFileSync(f, "utf8")
        .split("\n")
        .some((l) => target.test(l) && !/^\s*import\s+type\b/.test(l));
    const all = sources(path.join(ROOT, "src")).map((f) =>
      path.relative(ROOT, f).replace(/\\/g, "/"),
    );
    expect(all.filter((f) => runtime(path.join(ROOT, f), IMPORTS_REBUILD))).toEqual([
      "src/server/file-io/pmd/font-assets.ts",
    ]);
    const assets = /from\s+["'][^"']*pmd\/font-assets(\.[jt]s)?["']/;
    expect(all.filter((f) => runtime(path.join(ROOT, f), assets))).toEqual([
      "src/server/file-io/pmd-pages-worker.ts",
    ]);
  });

  it("lands in the built app beside the pages worker, matching its pin", () => {
    const built = path.join(ROOT, "dist/server/file-io");
    if (!existsSync(path.join(built, "pmd-pages-worker.js"))) return;
    const dir = path.join(built, "harfbuzz-subset");
    for (const f of ["harfbuzz-subset.wasm", "pin.json", "LICENSE"])
      expect(existsSync(path.join(dir, f)), f).toBe(true);
    const pin = JSON.parse(readFileSync(path.join(dir, "pin.json"), "utf8")) as { sha256: string };
    const wasm = readFileSync(path.join(dir, "harfbuzz-subset.wasm"));
    expect(createHash("sha256").update(wasm).digest("hex")).toBe(pin.sha256);
  });
});
