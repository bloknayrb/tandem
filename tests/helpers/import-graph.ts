import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { REPO_ROOT, SRC_FILES } from "./src-tree.js";

/**
 * The relative-import graph of `src/`, shared by the module-seam guards
 * (`tests/server/license-module-seam.test.ts`, `ownership-module-seam.test.ts`).
 *
 * Moved here from the licence seam test when the ownership flag needed the same
 * walk (#2358), with that test's assertions unchanged. A guard built on a walk
 * that silently resolves fewer edges passes vacuously — its "no define-less
 * bundle reaches X" becomes true of an empty graph — so the walk carries its
 * own positive controls (`tests/helpers/import-graph.test.ts`): a known
 * transitive path, and a fixture chain through every specifier shape below.
 *
 * **The walk fails closed.** A relative specifier it cannot resolve is
 * collected in `UNRESOLVED` rather than silently dropped from the graph — a
 * dropped edge is exactly how a forbidden import would read as absent.
 */

/** File extensions the walk treats as code. */
export const CODE = /\.(ts|mts|svelte|js|mjs)$/;

/**
 * Every module specifier in a file. The `import|export … from` arm spans lines
 * (`[^;'"]` matches newlines), so a multi-line `export { a, b } from "…"` and
 * an `import type { T } from "…"` both count; pattern borrowed from
 * `tests/docs/documents-boundary.test.ts`.
 *
 * **Comments are deliberately NOT stripped.** A regex comment stripper that
 * removes block comments first reads a line comment holding `src/*` as the
 * opening of a block, and silently deletes every import up to the next `*\/` —
 * neither resolved nor reported (live in `annotations/lifecycle.ts`). Over-
 * reading a commented-out import errs safe: it can only ADD an edge, or fail
 * the UNRESOLVED check loudly, never hide one.
 */
export function specifiers(src: string, opts: { runtimeOnly?: boolean } = {}): string[] {
  const out: string[] = [];
  const pattern =
    /\b(?:import|export)\s+(type\s+(?=(?:\{[^}]*\}|\*(?:\s+as\s+[\w$]+)?|[\w$]+(?:\s*,\s*\{[^}]*\})?)\s*from\b))?(?:[^;'"]*?\s+)?from\s*["']([^"']+)["']|\bimport\s+["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  for (const m of src.matchAll(pattern)) {
    // `runtimeOnly` drops a statement-level `import type` / `export type`, which
    // TypeScript erases. `import { type A }` stays: the statement is a real import.
    // The `type` group matches only a whole type clause that runs straight to
    // `from`, so a comment saying "we import type info here" above a real import
    // is not read as one, and neither is `import type from "…"` (a default
    // import named `type`). Both stay edges: over-reading errs safe.
    if (m[1] && opts.runtimeOnly) continue;
    out.push(m[2] ?? m[3] ?? m[4]);
  }
  return out;
}

/**
 * The `paths` aliases of tsconfig.json (`@client/` → `src/client/`, …), read
 * from the real table so a new alias is followed, not silently skipped.
 */
const ALIASES: [string, string][] = Object.entries(
  (
    JSON.parse(readFileSync(join(REPO_ROOT, "tsconfig.json"), "utf8")) as {
      compilerOptions: { paths: Record<string, string[]> };
    }
  ).compilerOptions.paths,
).map(([from, [to]]) => [from.replace(/\*$/, ""), to.replace(/\*$/, "")]);

/** Is `spec` a file of this repo (relative, or through a tsconfig alias) rather than a package? */
export function isLocalSpec(spec: string): boolean {
  return spec.startsWith(".") || ALIASES.some(([prefix]) => spec.startsWith(prefix));
}

/**
 * Resolve a relative or aliased specifier to a known `src/` file, mapping `.js`
 * to `.ts`; `null` if none.
 */
export function resolveSpec(
  fromRel: string,
  spec: string,
  files: ReadonlyMap<string, string> = SRC_FILES,
): string | null {
  const bare = spec.replace(/\?.*$/, "");
  const alias = ALIASES.find(([prefix]) => bare.startsWith(prefix));
  const base = alias
    ? posix.normalize(alias[1] + bare.slice(alias[0].length))
    : posix.normalize(posix.join(posix.dirname(fromRel), bare));
  const candidates = [
    base.replace(/\.js$/, ".ts"),
    base.replace(/\.mjs$/, ".mts"),
    base,
    `${base}.ts`,
    `${base}/index.ts`,
  ];
  return candidates.find((c) => files.has(c)) ?? null;
}

/**
 * The graph of `files`: each code file → the files its relative specifiers
 * resolve to. `runtimeOnly` leaves out the edges TypeScript erases.
 */
export function buildImportGraph(
  files: ReadonlyMap<string, string>,
  opts: { runtimeOnly?: boolean } = {},
): {
  codeFiles: string[];
  imports: Map<string, string[]>;
  unresolved: string[];
} {
  const codeFiles = [...files.keys()].filter((f) => CODE.test(f));
  const imports = new Map<string, string[]>();
  const unresolved: string[] = [];
  for (const file of codeFiles) {
    const targets: string[] = [];
    for (const spec of specifiers(files.get(file) as string, opts)) {
      if (!isLocalSpec(spec)) continue;
      const resolved = resolveSpec(file, spec, files);
      if (resolved) targets.push(resolved);
      else unresolved.push(`${file} -> ${spec}`);
    }
    imports.set(file, targets);
  }
  return { codeFiles, imports, unresolved };
}

/** Every file reachable from `entry` by relative imports in `imports`. */
export function closureIn(imports: ReadonlyMap<string, string[]>, entry: string): Set<string> {
  const seen = new Set<string>();
  const stack = [entry];
  while (stack.length) {
    const f = stack.pop() as string;
    if (seen.has(f)) continue;
    seen.add(f);
    for (const t of imports.get(f) ?? []) stack.push(t);
  }
  return seen;
}

/**
 * Tarjan: every group of two or more files that can each reach the others,
 * plus any file that imports itself. Each group sorted, the list sorted by
 * first file.
 */
export function importLoops(graph: ReadonlyMap<string, string[]>): string[][] {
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
  // Code-unit order for both sorts: `localeCompare` depends on the machine's locale data.
  return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

const SRC_GRAPH = buildImportGraph(SRC_FILES);

/** Every code file under `src/`. */
export const CODE_FILES: readonly string[] = SRC_GRAPH.codeFiles;
/** `src/` code file → the `src/` files it imports. */
export const IMPORTS: ReadonlyMap<string, string[]> = SRC_GRAPH.imports;
/** Relative specifiers in `src/` the walk could not resolve. */
export const UNRESOLVED: readonly string[] = SRC_GRAPH.unresolved;

/** Every `src/` file reachable from `entry`. */
export function closure(entry: string): Set<string> {
  return closureIn(IMPORTS, entry);
}

/**
 * Every `sidecarBundle("<name>")` entry in tsup.config.ts — the bundles that
 * carry no build `define`. Derived, so a new sidecar joins every check by itself.
 */
export function sidecarEntries(tsupConfigSource: string): string[] {
  return [...tsupConfigSource.matchAll(/sidecarBundle\(\s*"([\w-]+)"\s*\)/g)].map(
    (m) => `src/${m[1]}/index.ts`,
  );
}
