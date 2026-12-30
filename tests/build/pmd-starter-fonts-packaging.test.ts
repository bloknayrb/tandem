/**
 * The fonts a new `.pmd` starts with are read from disk beside the pages
 * worker's bundle (`pmd/new-file/starter.ts`). Without tsup's copy every built
 * app would fail to make one, while the source, which reads `vendor/`, works.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildImportGraph } from "../helpers/import-graph.js";
import { SRC_FILES } from "../helpers/src-tree.js";

const ROOT = path.resolve(import.meta.dirname, "../..");
const read = (f: string) => readFileSync(path.join(ROOT, f), "utf8");

describe("starter fonts packaging", () => {
  it("copies the folder beside the pages worker", () => {
    expect(read("tsup.config.ts")).toMatch(
      /cpSync\("vendor\/pmd-starter-fonts", "dist\/server\/file-io\/pmd-starter-fonts"/,
    );
  });

  it("holds each font's licence to the build", () => {
    expect(read("scripts/third-party-notices/generate.mjs")).toContain(
      "checkFontLicences(join(DIST, STARTER_FONTS)",
    );
  });

  it("reaches the converter only through the pages worker, whose bundle they are beside", () => {
    // A runtime import from any other bundle would look for them beside that one.
    const converter = "src/server/file-io/pmd/new-file/";
    const { imports } = buildImportGraph(SRC_FILES, { runtimeOnly: true });
    const importers = [...imports]
      .filter(([f, to]) => !f.startsWith(converter) && [...to].some((t) => t.startsWith(converter)))
      .map(([f]) => f);
    expect(importers).toEqual(["src/server/file-io/pmd-pages-worker.ts"]);
  });

  it("lands in the built app", () => {
    const built = path.join(ROOT, "dist/server/file-io");
    if (!existsSync(path.join(built, "pmd-pages-worker.js"))) return;
    const names = (dir: string) => readdirSync(dir).sort();
    expect(names(path.join(built, "pmd-starter-fonts"))).toEqual(
      names(path.join(ROOT, "vendor/pmd-starter-fonts")),
    );
  });
});
