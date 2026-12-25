/**
 * Word support is gone for good (ADR-061). This fails if a Word library, format
 * or file association comes back without that decision being reopened.
 *
 * It names the libraries Tandem once used or evaluated. A Word library not on
 * the list, or a hand-written reader, is caught only by the format checks: a
 * file type is openable only through `DocumentFormatSchema` and
 * `SUPPORTED_EXTENSIONS`. The refusals themselves are in
 * `tests/server/file-open-api.test.ts`, the tool text in
 * `tests/server/word-unsupported.test.ts`, and the OS associations in
 * `file-association-alignment.test.ts`.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SAVEABLE_FORMATS, SUPPORTED_EXTENSIONS } from "../../src/shared/constants.js";
import { DocumentFormatSchema } from "../../src/shared/types.js";
import { specifiers } from "../helpers/import-graph.js";
import { SRC_FILES } from "../helpers/src-tree.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf-8");

const WORD_PACKAGE =
  /^(mammoth|docx|docx-preview|docxtemplater|superdoc|@superdoc-dev\/.+|@harbour-enterprises\/superdoc)$/;

/** Package names a lockfile installs, at any depth. */
function lockedPackages(lock: string): string[] {
  const packages = (JSON.parse(lock) as { packages: Record<string, unknown> }).packages;
  return Object.keys(packages)
    .filter((key) => key.includes("node_modules/"))
    .map((key) => key.slice(key.lastIndexOf("node_modules/") + "node_modules/".length));
}

/** Bare package names a source file imports, statically or dynamically. */
function importedPackages(source: string): string[] {
  return specifiers(source)
    .filter((spec) => !spec.startsWith("."))
    .map((spec) =>
      spec
        .split("/")
        .slice(0, spec.startsWith("@") ? 2 : 1)
        .join("/"),
    );
}

describe("no Word support (ADR-061)", () => {
  it("no Word library is declared, locked or imported", () => {
    const pkg = JSON.parse(read("package.json")) as Record<string, Record<string, string>>;
    const declared = ["dependencies", "devDependencies", "optionalDependencies"].flatMap((k) =>
      Object.keys(pkg[k] ?? {}),
    );
    const locked = lockedPackages(read("package-lock.json"));
    const imported = [...SRC_FILES.values()].flatMap(importedPackages);

    // Anti-vacuity: each scan really reads its source.
    expect(declared).toContain("vitest");
    expect(locked).toContain("vitest");
    expect(imported).toContain("yjs");

    for (const names of [declared, locked, imported]) {
      expect(names.filter((n) => WORD_PACKAGE.test(n))).toEqual([]);
    }
  });

  it("the scans find a planted library", () => {
    const lock = JSON.stringify({
      packages: { "": {}, "node_modules/a/node_modules/mammoth": {} },
    });
    expect(lockedPackages(lock).filter((n) => WORD_PACKAGE.test(n))).toEqual(["mammoth"]);
    const source = 'const m = await import("@superdoc-dev/sdk/x");\nimport J from "docx";\n';
    expect(
      importedPackages(source)
        .filter((n) => WORD_PACKAGE.test(n))
        .sort(),
    ).toEqual(["@superdoc-dev/sdk", "docx"]);
  });

  it("no format or extension list includes it", () => {
    expect(DocumentFormatSchema.options).not.toContain("docx");
    expect([...SAVEABLE_FORMATS]).not.toContain("docx");
    expect([...SUPPORTED_EXTENSIONS].filter((e) => e.startsWith(".doc"))).toEqual([]);
  });
});
