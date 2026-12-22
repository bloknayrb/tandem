/**
 * Who may write an imported annotation: nobody, today (ADR-035 Unit 8h, ADR-060).
 *
 * The record shape stays (`author: "import"`, `importSource`), because older
 * documents hold such records and a future importer will write them. An importer
 * is a write family of its own, outside `AnnotationLifecycle`, so adding one is a
 * decision: this sweep fails when an `author: "import"` key first appears in
 * `src/`, and the PR that adds the importer names its file here.
 *
 * Residual: a write spelled through a constant (`author: IMPORT`), or one that
 * spreads a stored import record it read back, is not caught. A static scan
 * cannot tell a record's provenance.
 */
import { describe, expect, it } from "vitest";
import { SRC_FILES, stripComments } from "../helpers/src-tree.js";

const IMPORT_AUTHOR_LITERAL = /author\s*:\s*["']import["']/;

/** Paths whose comment-stripped text holds an `author: "import"` key, sorted. */
function filesWritingImportAuthor(files: ReadonlyMap<string, string>): string[] {
  return [...files]
    .filter(([, contents]) => IMPORT_AUTHOR_LITERAL.test(stripComments(contents)))
    .map(([rel]) => rel)
    .sort();
}

describe("the import author seam", () => {
  it("has no writer in src/", () => {
    // Control first: an empty sweep would pass any "nobody" pin.
    expect(SRC_FILES.size, "control: the sweep found source files").toBeGreaterThan(100);
    expect(filesWritingImportAuthor(SRC_FILES)).toStrictEqual([]);
  });

  it("turns red on a writer, and only on one", () => {
    const file = "src/server/annotations/sibling.ts";
    for (const src of [
      'map.set(id, { ...rec, author: "import" });',
      "const r = { author: 'import' };",
    ]) {
      expect(filesWritingImportAuthor(new Map([[file, src]]))).toStrictEqual([file]);
    }
    // Read-side mentions stay green: a comment, a comparison, a type union.
    const reader = [
      '// stored as author: "import" until promoted',
      '/* author: "import" */',
      'if (a.author === "import") skip();',
      'type Author = "user" | "claude" | "import";',
    ].join("\n");
    expect(filesWritingImportAuthor(new Map([[file, reader]]))).toStrictEqual([]);
  });
});
