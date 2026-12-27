import { describe, expect, it } from "vitest";
import { buildImportGraph, closureIn, importLoops } from "../helpers/import-graph.js";
import { SRC_FILES } from "../helpers/src-tree.js";

/**
 * The files under `src/` that sit in an import loop, pinned as an exact list.
 *
 * A loop means none of its files can be loaded, tested or reasoned about
 * without the others. Until 2026-12-27 one loop held 54 server files, because
 * three modules imported two small host checks from `mcp/api-routes.ts`, which
 * imports every route. Moving the checks to the leaf `mcp/origin-checks.ts`
 * cut that loop to 13 files. Nothing would have stopped the next such import.
 *
 * The rule: `LOOPS` is exact. A file that joins a loop fails the test, and so
 * does a file that leaves one, so the list is lowered when a loop is broken and
 * cannot quietly regrow. Adding a file here needs a reason in the PR; the right
 * fix is usually a leaf module both sides can import.
 *
 * What counts as an edge:
 *  - `import … from`, `export … from`, a bare `import "…"`, and a dynamic
 *    `import("…")`. The dynamic form counts on purpose: `documents-boundary.test.ts`
 *    rejects a plain no-cycles gate because `await import()` dissolves any cycle
 *    on paper while the modules still need each other. Counting it removes that
 *    way out.
 *  - A statement-level `import type` / `export type` does NOT count: TypeScript
 *    erases it, so it cannot make two modules need each other at load.
 *    `import { type A }` still counts (the statement stays a real import under
 *    `verbatimModuleSyntax`).
 *  - Comments are not stripped, as in `tests/helpers/import-graph.ts`: a
 *    commented-out import can only add an edge, never hide one.
 *  - A tsconfig alias (`@client/…`, `@shared/…`, `@server/…`) is followed like
 *    a relative path.
 *
 * `documents-boundary.test.ts` keeps its stricter rule for `documents/` (no loop
 * contained inside that directory at all); this file is the repo-wide floor.
 */

/**
 * Every loop in `src/`, each sorted, the list sorted by first file. Lower it
 * when a loop is broken. The first group is the document knot ADR-035 calls
 * temporary (`document-store.ts` is a shell); `docs/plans/2026-12-27-tech-debt.md`
 * tracks it.
 */
const LOOPS: string[][] = [
  [
    "src/client/editor/extensions/find-replace.ts",
    "src/client/editor/extensions/frontmatter-view.ts",
    "src/client/editor/extensions/raw-join-guard.ts",
    "src/client/editor/extensions/size-guard.ts",
  ],
  [
    "src/server/annotations/migrations/index.ts",
    "src/server/annotations/migrations/runner.ts",
    "src/server/annotations/migrations/v1_to_v2.ts",
    "src/server/annotations/schema.ts",
  ],
  [
    "src/server/documents/annotation-wiring.ts",
    "src/server/documents/autosave.ts",
    "src/server/documents/open.ts",
    "src/server/documents/scratchpad-session.ts",
    "src/server/documents/short-name-records.ts",
    "src/server/mcp/annotations.ts",
    "src/server/mcp/document-service.ts",
    "src/server/mcp/document-store.ts",
    "src/server/mcp/document.ts",
    "src/server/mcp/edit-deleted-annotations.ts",
    "src/server/mcp/edit-reanchor.ts",
    "src/server/mcp/owned-op.ts",
    "src/server/mcp/typing-presence.ts",
  ],
  [
    "src/server/file-io/hardbreak-normalize.ts",
    "src/server/file-io/markdown.ts",
    "src/server/file-io/mdast-ydoc.ts",
    "src/server/mcp/document-model.ts",
  ],
  ["src/shared/positions/types.ts", "src/shared/types.ts"],
];

const RUNTIME = { runtimeOnly: true } as const;
const SRC_RUNTIME = buildImportGraph(SRC_FILES, RUNTIME);

describe("import loops in src/", () => {
  it("are exactly the pinned list", () => {
    expect(
      importLoops(SRC_RUNTIME.imports),
      "a file joined or left an import loop. Joined: move the shared piece to a leaf module both sides import (see mcp/origin-checks.ts). Left, or a file in a loop was split or renamed: update LOOPS to match.",
    ).toEqual(LOOPS);
  });

  it("resolves every relative import it walks", () => {
    // An edge the walk cannot resolve would read as no edge, and so as no loop.
    // The one entry is an example inside a comment (comments are not stripped).
    expect(SRC_RUNTIME.unresolved).toEqual([
      "src/client/svelte-harness/registry.ts -> ../path/to/Component.svelte",
    ]);
  });

  it("origin-checks.ts stays a leaf: nothing it reaches is under src/server", () => {
    const leaf = "src/server/mcp/origin-checks.ts";
    expect(SRC_RUNTIME.imports.has(leaf), "the file moved or was renamed; update this test").toBe(
      true,
    );
    const reached = [...closureIn(SRC_RUNTIME.imports, leaf)].filter(
      (file) => file !== leaf && file.startsWith("src/server/"),
    );
    expect(reached).toEqual([]);
  });

  describe("the detector", () => {
    const loopsOf = (entries: Record<string, string>) =>
      importLoops(buildImportGraph(new Map(Object.entries(entries)), RUNTIME).imports);

    it("finds a loop closed by a static import", () => {
      const found = loopsOf({
        "src/a.ts": 'import { b } from "./b.js";',
        "src/b.ts": 'export { a } from "./a.js";',
        "src/c.ts": 'import { a } from "./a.js";',
      });
      expect(found).toEqual([["src/a.ts", "src/b.ts"]]);
    });

    it("counts a dynamic import() as an edge, so it cannot hide a loop", () => {
      const found = loopsOf({
        "src/a.ts": 'import { b } from "./b.js";',
        "src/b.ts": 'const a = await import("./a.js");',
      });
      expect(found).toEqual([["src/a.ts", "src/b.ts"]]);
    });

    it("does not count a statement-level type import or re-export", () => {
      const found = loopsOf({
        "src/a.ts": 'import { b } from "./b.js";',
        "src/b.ts": 'import type { A } from "./a.js";\nexport type { A2 } from "./a.js";',
      });
      expect(found).toEqual([]);
    });

    it("is not fooled by a comment that says `import type` above a real import", () => {
      const found = loopsOf({
        "src/a.ts": 'import { b } from "./b.js";',
        "src/b.ts": '// we import type info here\nimport { a } from "./a.js";',
      });
      expect(found).toEqual([["src/a.ts", "src/b.ts"]]);
    });

    it("counts a default import that is named `type`", () => {
      const found = loopsOf({
        "src/a.ts": 'import { b } from "./b.js";',
        "src/b.ts": 'import type from "./a.js";',
      });
      expect(found).toEqual([["src/a.ts", "src/b.ts"]]);
    });

    it("drops every shape of type-only statement", () => {
      for (const statement of [
        'import type A from "./a.js";',
        'import type A, { B } from "./a.js";',
        'import type * as A from "./a.js";',
        'import type {\n  A,\n  B,\n} from "./a.js";',
        'export type * from "./a.js";',
      ]) {
        const found = loopsOf({ "src/a.ts": 'import { b } from "./b.js";', "src/b.ts": statement });
        expect(found, statement).toEqual([]);
      }
    });

    it("follows a tsconfig alias, so an aliased import cannot hide a loop", () => {
      const found = loopsOf({
        "src/client/a.ts": 'import { b } from "./b.js";',
        "src/client/b.ts": 'import { a } from "@client/a.js";',
      });
      expect(found).toEqual([["src/client/a.ts", "src/client/b.ts"]]);
    });

    it("counts an inline `type` specifier, which stays a real import", () => {
      const found = loopsOf({
        "src/a.ts": 'import { b } from "./b.js";',
        "src/b.ts": 'import { type A } from "./a.js";',
      });
      expect(found).toEqual([["src/a.ts", "src/b.ts"]]);
    });

    it("finds a multi-line import and a three-file loop", () => {
      const found = loopsOf({
        "src/a.ts": 'import {\n  b,\n} from "./b.js";',
        "src/b.ts": 'import "./c.js";',
        "src/c.ts": 'import { a } from "./a.js";',
      });
      expect(found).toEqual([["src/a.ts", "src/b.ts", "src/c.ts"]]);
    });
  });
});
