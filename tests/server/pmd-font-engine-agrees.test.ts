/**
 * The engine lays out a file the same with its rebuilt faces as with the
 * file's own (ADR-063 rule 5): every sample and the fidelity fixture give
 * byte-identical layout records, and stay valid. If a rebuild changed metrics
 * or shaping, the window's text would not sit on the engine's lines.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { fontSource, rebuildFonts, withFaces } from "../../src/server/file-io/pmd/font-assets.js";
import { PmdLayout, prepareForLayout } from "../../src/server/file-io/pmd/layout-engine.js";

const root = path.resolve(import.meta.dirname, "../..");
const FILES = [
  "tests/fixtures/pmd/article.pmd",
  "tests/fixtures/pmd/form.pmd",
  "tests/fixtures/pmd/invoice.pmd",
  "tests/fixtures/pmd/report.pmd",
  "tests/fixtures/pmd-fidelity/fidelity.pmd",
];

let module: WebAssembly.Module;
beforeAll(async () => {
  module = await WebAssembly.compile(readFileSync(path.join(root, "vendor/pmd-web/pmd.wasm")));
});

function laidOut(text: string) {
  const prepared = prepareForLayout(text);
  if (!prepared.ok) throw new Error("not a .pmd");
  const layout = new PmdLayout(module, prepared.text);
  return { record: layout.record(), valid: layout.verdict.valid };
}

describe("rebuilt faces lay out like the file's own", () => {
  for (const file of FILES) {
    it(path.basename(file), () => {
      const text = readFileSync(path.join(root, file), "utf8");
      const source = fontSource(text);
      if (!source.ok || source.same) throw new Error("no font assets");
      const fonts = rebuildFonts(source.assets);
      if (!fonts.ok) throw new Error(fonts.reason);
      const bytes = new Map(fonts.faces.map((f) => [f.family, f.bytes]));
      const byId = Object.fromEntries(
        Object.entries(fonts.families).map(([id, family]) => [id, bytes.get(family) as Uint8Array]),
      );
      const rebuilt = withFaces(text, byId);
      if (rebuilt === null) throw new Error("faces not substituted");
      if (source.assets.length > 0) expect(rebuilt).not.toBe(text);
      const before = laidOut(text);
      const after = laidOut(rebuilt);
      expect(after.valid).toBe(true);
      expect(before.valid).toBe(true);
      expect(after.record).toBe(before.record);
    });
  }
});
