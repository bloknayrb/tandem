import { describe, expect, it } from "vitest";
import { CODE, resolveSpec } from "../helpers/import-graph.js";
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
 *
 * `documents-boundary.test.ts` keeps its stricter rule for `documents/` (no loop
 * contained inside that directory at all); this file is the repo-wide floor.
 */

const EDGE =
  /\b(?:import|export)\s+(type\s+)?(?:[^;'"]*?\s+)?from\s*["']([^"']+)["']|\bimport\s+["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;

/** The specifiers of every edge in `src` that survives to run time. */
function runtimeSpecifiers(src: string): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(EDGE)) {
    if (m[1]) continue; // `import type … from` / `export type … from`
    out.push(m[2] ?? m[3] ?? m[4]);
  }
  return out;
}

function runtimeGraph(files: ReadonlyMap<string, string>): Map<string, string[]> {
  const graph = new Map<string, string[]>();
  for (const [file, text] of files) {
    if (!CODE.test(file)) continue;
    const targets: string[] = [];
    for (const spec of runtimeSpecifiers(text)) {
      if (!spec.startsWith(".")) continue;
      const resolved = resolveSpec(file, spec, files);
      if (resolved && CODE.test(resolved)) targets.push(resolved);
    }
    graph.set(file, targets);
  }
  return graph;
}

/** Tarjan: every group of two or more files that can each reach the others, plus self-imports. */
function loops(graph: ReadonlyMap<string, string[]>): string[][] {
  let next = 0;
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const out: string[][] = [];
  const visit = (v: string): void => {
    index.set(v, next);
    low.set(v, next++);
    stack.push(v);
    onStack.add(v);
    for (const w of graph.get(v) ?? []) {
      if (!index.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v) as number, low.get(w) as number));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v) as number, index.get(w) as number));
      }
    }
    if (low.get(v) !== index.get(v)) return;
    const group: string[] = [];
    let w: string;
    do {
      w = stack.pop() as string;
      onStack.delete(w);
      group.push(w);
    } while (w !== v);
    if (group.length > 1 || (graph.get(v) ?? []).includes(v)) out.push(group.sort());
  };
  for (const v of graph.keys()) if (!index.has(v)) visit(v);
  return out.sort((a, b) => a[0].localeCompare(b[0]));
}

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

describe("import loops in src/", () => {
  it("are exactly the pinned list", () => {
    expect(
      loops(runtimeGraph(SRC_FILES)),
      "a file joined or left an import loop. Joined: move the shared piece to a leaf module both sides import (see mcp/origin-checks.ts). Left: lower LOOPS to match.",
    ).toEqual(LOOPS);
  });

  it("origin-checks.ts stays a leaf: it imports nothing under src/server", () => {
    const targets = runtimeGraph(SRC_FILES).get("src/server/mcp/origin-checks.ts");
    expect(targets, "the file moved or was renamed; update this test").toBeDefined();
    expect(targets).toEqual(["src/shared/constants.ts"]);
  });

  describe("the detector", () => {
    const tree = (entries: Record<string, string>) => new Map(Object.entries(entries));

    it("finds a loop closed by a static import", () => {
      const found = loops(
        runtimeGraph(
          tree({
            "src/a.ts": 'import { b } from "./b.js";',
            "src/b.ts": 'export { a } from "./a.js";',
            "src/c.ts": 'import { a } from "./a.js";',
          }),
        ),
      );
      expect(found).toEqual([["src/a.ts", "src/b.ts"]]);
    });

    it("counts a dynamic import() as an edge, so it cannot hide a loop", () => {
      const found = loops(
        runtimeGraph(
          tree({
            "src/a.ts": 'import { b } from "./b.js";',
            "src/b.ts": 'const a = await import("./a.js");',
          }),
        ),
      );
      expect(found).toEqual([["src/a.ts", "src/b.ts"]]);
    });

    it("does not count a statement-level type import or re-export", () => {
      const found = loops(
        runtimeGraph(
          tree({
            "src/a.ts": 'import { b } from "./b.js";',
            "src/b.ts": 'import type { A } from "./a.js";\nexport type { A2 } from "./a.js";',
          }),
        ),
      );
      expect(found).toEqual([]);
    });

    it("counts an inline `type` specifier, which stays a real import", () => {
      const found = loops(
        runtimeGraph(
          tree({
            "src/a.ts": 'import { b } from "./b.js";',
            "src/b.ts": 'import { type A } from "./a.js";',
          }),
        ),
      );
      expect(found).toEqual([["src/a.ts", "src/b.ts"]]);
    });

    it("finds a multi-line import and a three-file loop", () => {
      const found = loops(
        runtimeGraph(
          tree({
            "src/a.ts": 'import {\n  b,\n} from "./b.js";',
            "src/b.ts": 'import "./c.js";',
            "src/c.ts": 'import { a } from "./a.js";',
          }),
        ),
      );
      expect(found).toEqual([["src/a.ts", "src/b.ts", "src/c.ts"]]);
    });
  });
});
