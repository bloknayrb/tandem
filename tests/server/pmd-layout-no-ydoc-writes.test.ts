import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * ADR-063 rule 10: runs, digests and layout keys are never written to any
 * Y.Doc. The pages code only reads the document: this scans every file of it
 * for a Y.Doc writer, and holds the worker, the shared digest and matcher
 * and the window's runs module to no value import of yjs at all (Y reads on
 * the server are confined to `pmd-block-text.ts` and the pages route).
 */

const PAGES_CODE = [
  "src/server/file-io/pmd-pages-worker.ts",
  "src/server/file-io/pmd-pages.ts",
  "src/server/file-io/pmd-block-text.ts",
  "src/server/file-io/pmd/block-runs.ts",
  "src/server/file-io/pmd/record-runs.ts",
  "src/server/file-io/pmd/page-strip.ts",
  "src/server/file-io/pmd/layout-hits.ts",
  "src/server/mcp/routes/pmd-pages.ts",
  "src/server/mcp/routes/pmd-runs.ts",
  "src/server/mcp/routes/pmd-runs-page.ts",
  "src/server/mcp/routes/pmd-fonts.ts",
  "src/shared/pmd/block-digest.ts",
  "src/shared/pmd/block-map.ts",
  "src/client/utils/pmd-runs.ts",
];

const NO_YJS = [
  "src/server/file-io/pmd-pages-worker.ts",
  "src/server/file-io/pmd/block-runs.ts",
  "src/server/file-io/pmd/page-strip.ts",
  "src/shared/pmd/block-digest.ts",
  "src/shared/pmd/block-map.ts",
  "src/client/utils/pmd-runs.ts",
];

const WRITERS: [string, RegExp][] = [
  ["transact", /\btransact\s*\(/],
  ["an origin helper", /\bwith(?:Mcp|FileSync|Internal|Reload|ModeRelease|Browser)\s*\(/],
  ["the origins module", /shared\/origins/],
  ["mdastToYDoc", /\bmdastToYDoc\b/],
  ["a Y type built", /\bnew Y\./],
  ["an update applied", /\bapplyUpdate\b/],
  ["an attribute set", /\.setAttribute\s*\(/],
  ["an insert", /\.insert\s*\(/],
  ["a format", /\.format\s*\(/],
  ["a Y.Map write", /\bget(?:Map|Array|Text|XmlFragment)\([^)]*\)\s*\.(?:set|delete|push)\s*\(/],
];

describe("pages code writes no Y.Doc (ADR-063 rule 10)", () => {
  it.each(PAGES_CODE)("%s holds no Y.Doc writer", (file) => {
    const src = readFileSync(file, "utf8");
    for (const [what, re] of WRITERS) expect(re.test(src), `${file}: ${what}`).toBe(false);
  });

  it.each(NO_YJS)("%s imports no yjs value", (file) => {
    const src = readFileSync(file, "utf8");
    expect(/^import (?!type\b)[^;]*from "yjs"/m.test(src)).toBe(false);
  });

  it("would notice a writer", () => {
    expect(WRITERS.some(([, re]) => re.test("doc.transact(() => {})"))).toBe(true);
    expect(WRITERS.some(([, re]) => re.test('doc.getMap(META).set("k", 1)'))).toBe(true);
    expect(/^import (?!type\b)[^;]*from "yjs"/m.test('import * as Y from "yjs";')).toBe(true);
  });
});
