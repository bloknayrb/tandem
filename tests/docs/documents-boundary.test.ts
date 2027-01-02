/**
 * The `src/server/documents/` boundary is an inventory, not a cycle check.
 *
 * ADR-034 moves the file-open pipeline behind named entry points under
 * `documents/`. The thing that can silently undo that is not a behavioural
 * break — it is an import edge: a module reaching past the seam, or the seam
 * reaching back into the implementation it replaced.
 *
 * **Why an edge inventory rather than "assert no cycles".** Both were tried on
 * paper first and the cycle framing loses three ways:
 *
 *   1. It is red today and stays red. `documents/open.ts` sits in a
 *      strongly-connected component of 13 files (`tests/docs/import-cycles.test.ts`
 *      pins it; until 2026-12-27 it held 54 and closed through `mcp/api-routes.ts`),
 *      all static value imports. (The illustration used to be
 *      `open.ts -> mcp/file-opener.ts -> mcp/annotations.ts -> mcp/document.ts
 *      -> open.ts`; Unit 7c deleted the second node, so that particular path
 *      is gone while the argument is not: the SCC survives it.)
 *      None of that is in ADR-034's scope, so a gate keyed on it could only
 *      ever be skipped.
 *   2. A gate keyed on a *directory* is satisfied by emptying the directory.
 *      Move the pipeline to `src/server/mcp/open-pipeline.ts`, leave
 *      `documents/open.ts` as a facade, and "no cycle through documents/" is
 *      green with the deliverable unmet.
 *   3. It would need a dynamic-`import()` exemption (ADR-034 Unit 7a keeps one
 *      deliberately), and that exemption is a general-purpose cycle solvent:
 *      any new cycle is dissolved by rewriting one edge as `await import()`,
 *      which is precisely the idiom this unit teaches.
 *
 * An exact-set inventory has none of those properties. It is green the moment
 * it is written, it fails on *deletion* as well as addition, and most mutants
 * that matter show up as a row: an `export … from "…reload-family.js"` left
 * behind adds a fan-in row; a launder through a new compat module adds a
 * fan-in row from that new module; emptying `documents/` removes rows.
 *
 * **"Most" is exact, and the exception was demonstrated rather than reasoned
 * about.** A guard keyed on an EDGE is defeated by anything that does not
 * create one. A sanctioned consumer can `export { restoreDocumentFromBackup };`
 * — a BARE re-export, no specifier — and any module may then import it from
 * there. No new specifier, so no new row here, and 25 specs stayed green with
 * an arbitrary extra consumer in place. The `export … from` form is caught
 * only incidentally, because it happens to carry a specifier. The re-export
 * question is asked directly in `tests/server/documents-open.test.ts` instead,
 * where the sanctioned list lives.
 *
 * The one cycle property this unit actually controls is kept, narrowly: no
 * cycle may be contained *entirely within* `documents/`. That is green today
 * and the sibling modules ADR-034 adds must not tangle with each other.
 *
 * Companion to `registry-primitive-containment.test.ts`, whose three-layer
 * shape this borrows: a runtime surface pin that text games cannot reach, plus
 * source-derived sweeps that catch what the runtime cannot see.
 */

import { readdirSync, readFileSync, statSync } from "fs";
import { extname, join, posix, relative } from "path";
import { describe, expect, it } from "vitest";
import { hasExtension, isSourceFile, SOURCE_EXTENSIONS } from "../helpers/source-extensions.js";
import { timeoutMs } from "../helpers/timing.js";

const REPO_ROOT = join(import.meta.dirname, "..", "..");
const SRC = join(REPO_ROOT, "src");
const DOCUMENTS = "server/documents/";
const TESTING_SEAM = "server/documents/registry-testing.ts";

/**
 * tsconfig `paths`, DERIVED — never hand-written.
 *
 * `resolveSpec` treats an unrecognised non-relative specifier as a package
 * import and drops it. So a hand-written table plus one new alias
 * (`"@docs/*": ["src/server/documents/*"]`) makes every `@docs/...` edge
 * vanish from this graph with nothing reported: not an edge, not unresolved,
 * green. Reading the real table means a new alias is either handled or it
 * fails the pin below — it cannot silently narrow the sweep.
 */
function tsconfigAliases(): Array<[string, string]> {
  // Parsed as strict JSON on purpose. `stripComments` is for TypeScript and
  // blanks non-specifier strings, which would erase these very values -- and a
  // naive regex stripper is no better here, because `"src/server/*"` contains a
  // block-comment opener. tsconfig.json has no comments today; if that changes,
  // this throws rather than silently reading a truncated table.
  const raw = readFileSync(join(REPO_ROOT, "tsconfig.json"), "utf8");
  const paths = (JSON.parse(raw) as { compilerOptions: { paths: Record<string, string[]> } })
    .compilerOptions.paths;
  return Object.entries(paths).map(([from, [to]]) => [
    from.replace(/\*$/, ""),
    (to as string).replace(/^src\//, "").replace(/\*$/, ""),
  ]);
}
const ALIASES = tsconfigAliases();

type EdgeKind = "value" | "type" | "dynamic";
interface Edge {
  from: string;
  to: string;
  kind: EdgeKind;
}

/**
 * Blank comments to spaces, preserving offsets, so a prose mention of a module
 * specifier is not read as an import.
 *
 * This is a scanner rather than two regexes because the regex version was
 * unsound in both directions, and both were demonstrated: a string containing
 * `/*` (e.g. `const g = "docs/*"`) opened a block comment that ran to the
 * file's next `*​/` and swallowed every import in between — failing GREEN; and
 * a `//` guard written as `[^:]` to protect `https://` let `"a://…"` be read
 * as live code — failing red. Comments and strings have to be recognised in
 * one pass, because which one you are inside decides what the other means.
 */
/**
 * Is the string literal starting at `quoteAt` a module specifier?
 *
 * Only `from "…"`, a bare side-effect `import "…"`, and `import("…")` count.
 * Everything else is data, and its contents must not be readable as code.
 */
function inSpecifierPosition(text: string, quoteAt: number): boolean {
  let k = quoteAt - 1;
  while (k >= 0 && /\s/.test(text[k])) k -= 1;
  if (text[k] === "(") {
    let m = k - 1;
    while (m >= 0 && /\s/.test(text[m])) m -= 1;
    return /\bimport$/.test(text.slice(Math.max(0, m - 5), m + 1));
  }
  return /\b(?:from|import)$/.test(text.slice(Math.max(0, k - 5), k + 1));
}

function stripComments(text: string): string {
  const out = text.split("");
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k += 1) if (out[k] !== "\n") out[k] = " ";
  };
  let i = 0;
  while (i < text.length) {
    const two = text.slice(i, i + 2);
    if (two === "//") {
      let j = i;
      while (j < text.length && text[j] !== "\n") j += 1;
      blank(i, j);
      i = j;
    } else if (two === "/*") {
      const end = text.indexOf("*/", i + 2);
      const j = end === -1 ? text.length : end + 2;
      blank(i, j);
      i = j;
    } else if (text[i] === '"' || text[i] === "'" || text[i] === "`") {
      const quote = text[i];
      let j = i + 1;
      while (j < text.length && text[j] !== quote) {
        if (text[j] === "\\") j += 1;
        else if (quote !== "`" && text[j] === "\n") break;
        j += 1;
      }
      // A module specifier IS a string, so these cannot all be blanked. But a
      // string that is NOT in specifier position must be, or its contents stay
      // readable and `const s = "a://import { z } from '../x.js'"` invents an
      // edge. Position is decided by the token before the quote.
      if (!inSpecifierPosition(text, i)) blank(i + 1, Math.min(j, text.length));
      i = j + 1;
    } else {
      i += 1;
    }
  }
  return out.join("");
}

/** Every source file under `src/`, not narrowed to `.ts`. Scoping this to the
 *  extension the boundary happens to use today would let a `.mts`/`.cts`/
 *  `.svelte` module cross it unseen, and a sweep that finds zero offenders
 *  reads exactly like a pass. Declaration files carry no runtime edges. */
function sourceFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      // Shared with `documents-open.test.ts` rather than spelled twice: the
      // two guards defer coverage to each other, and a deferral to a guard
      // that walks a NARROWER set is a hole in both at once. See
      // `helpers/source-extensions.ts`.
      else if (isSourceFile(name)) {
        out.push(relative(SRC, full).split("\\").join("/"));
      }
    }
  };
  walk(SRC);
  return out.sort();
}

/**
 * Resolve a specifier to a src-relative path, or `null` for a package import.
 * Returns `"UNRESOLVED:<spec>"` for anything it cannot place — the caller
 * fails closed on those rather than skipping them, because a resolver that
 * quietly drops what it does not understand reports a clean graph.
 */
function resolveSpec(spec: string, fromRel: string): string | null {
  let base: string;
  const alias = ALIASES.find(([a]) => spec.startsWith(a));
  if (alias) base = alias[1] + spec.slice(alias[0].length);
  else if (spec.startsWith(".")) base = posix.normalize(posix.join(posix.dirname(fromRel), spec));
  else return null;

  const candidates = base.endsWith(".js")
    ? [`${base.slice(0, -3)}.ts`, `${base.slice(0, -3)}.tsx`, base]
    : [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`];
  for (const c of candidates) {
    if (statSync(join(SRC, c), { throwIfNoEntry: false })?.isFile()) return c;
  }
  return `UNRESOLVED:${spec}`;
}

/**
 * Classification is **per statement**, never per target module. `open.ts` names
 * `mcp/file-opener.js` twice two lines apart — once `import type`, once
 * `export … from` — and collapsing those by target lets the type edge swallow
 * the value edge, which turns every assertion below green at once.
 *
 * `export … from` is counted. The repo's other import walker
 * (`tests/shared/ydoc-import-ceiling.test.ts`) matches `import … from` only, so
 * reusing it here would ship a gate blind to a re-export — the single most
 * likely way this boundary gets undone.
 */
const STATEMENT =
  /\b(?:import|export)\s+(type\s+)?(?:[^;'"]*?\s+)?from\s*["']([^"']+)["']|\bimport\s+["']([^"']+)["']/g;
const DYNAMIC = /\bimport\s*\(\s*(["'`])([^"'`]*)\1\s*\)/g;
/** Any other `import(` — a template with `${…}`, a concatenation, a variable.
 *  Recorded as unresolved so it fails closed; `await import()` is the
 *  sanctioned idiom in exactly this area, so a spelling the resolver cannot
 *  read must not simply disappear from the graph. */
const DYNAMIC_OPAQUE = /\bimport\s*\((?!\s*(["'`])[^"'`]*\1\s*\))\s*[^)]/g;

function buildGraph(): { edges: Edge[]; unresolved: Array<[string, string]> } {
  const edges: Edge[] = [];
  const unresolved: Array<[string, string]> = [];
  for (const rel of sourceFiles()) {
    const text = stripComments(readFileSync(join(SRC, rel), "utf8"));
    const record = (spec: string, kind: EdgeKind) => {
      const to = resolveSpec(spec, rel);
      if (to === null) return;
      if (to.startsWith("UNRESOLVED:")) unresolved.push([rel, spec]);
      else edges.push({ from: rel, to, kind });
    };
    for (const m of text.matchAll(STATEMENT)) {
      record(m[2] ?? m[3], m[1] ? "type" : "value");
    }
    for (const m of text.matchAll(DYNAMIC)) {
      if (m[2].includes("${")) unresolved.push([rel, m[2]]);
      else record(m[2], "dynamic");
    }
    for (const m of text.matchAll(DYNAMIC_OPAQUE)) unresolved.push([rel, m[0].trim()]);
  }
  return { edges, unresolved };
}

function format(e: Edge): string {
  return `${e.from} -> ${e.to} (${e.kind})`;
}

/**
 * Count the rows, do not dedupe them.
 *
 * A `Set` keyed on the formatted string was the guard's worst hole: sixteen
 * modules already hold a `(value)` row into `documents/`, so any of them could
 * add `export * from "../documents/open.js"` — turning an already-sanctioned
 * module into an unrestricted public facade for the whole directory — and the
 * set came out byte-identical. Counting makes a second statement a second row.
 */
function tally(edges: Edge[]): string[] {
  const counts = new Map<string, number>();
  for (const e of edges) counts.set(format(e), (counts.get(format(e)) ?? 0) + 1);
  return [...counts].map(([row, n]) => `${row} x${n}`).sort();
}

/**
 * Written down, not derived: this is the review inventory. Every import edge
 * that crosses into or out of `src/server/documents/`. Adding a row is a
 * decision someone makes deliberately; that edit is the point of the file.
 */
const FAN_IN = [
  // The permission card names the file an open would really reach, so it asks
  // the opener's own resolver instead of repeating it.
  "server/acp/permission-view.ts -> server/documents/open.ts (value) x1",
  "server/bootstrap/hocuspocus-lifecycle.ts -> server/documents/crash-saves.ts (value) x1",
  "server/bootstrap/hocuspocus-lifecycle.ts -> server/documents/dirty.ts (value) x1",
  // A swapped-in Y.Doc keeps what the user was told of its file.
  "server/bootstrap/hocuspocus-lifecycle.ts -> server/documents/hidden-text-told.ts (value) x1",
  "server/bootstrap/hocuspocus-lifecycle.ts -> server/documents/pmd-kept-answers.ts (value) x1",
  "server/bootstrap/hocuspocus-lifecycle.ts -> server/documents/registry.ts (value) x1",
  "server/events/observers/ctrl-meta.ts -> server/documents/registry.ts (value) x1",
  "server/events/queue.ts -> server/documents/dirty.ts (value) x1",
  // The direct-edits review: its setting is saved when it changes, the edit tools
  // record what they change, and a closed file's colours outlive its session (#1517).
  "server/events/queue.ts -> server/documents/review-choice.ts (value) x1",
  "server/index.ts -> server/documents/closed-attribution.ts (value) x1",
  "server/mcp/direct-edit-recording.ts -> server/documents/direct-edits.ts (value) x1",
  "server/listen-failure.ts -> server/documents/just-opened.ts (value) x1",
  "server/mcp/document-service.ts -> server/documents/just-opened.ts (value) x1",
  "server/mcp/document-service.ts -> server/documents/not-reopened.ts (value) x1",
  "server/mcp/document-service.ts -> server/documents/closed-attribution.ts (value) x1",
  "server/mcp/routes/document-raw.ts -> server/documents/markdown-source.ts (value) x1",
  "server/mcp/routes/document-reload.ts -> server/documents/markdown-source.ts (value) x1",
  "server/mcp/routes/sessions.ts -> server/documents/closed-attribution.ts (value) x1",
  // #2610: the md adapter's parse skips the (bounded but costly) parse when the
  // pre-parse block count already refuses the document, by the same function
  // `assertPreparedFits` runs, so the two can never disagree.
  "server/file-io/index.ts -> server/documents/block-count.ts (value) x1",
  // The .pmd adapter caps the blocks its worker may read by the same floor.
  "server/file-io/pmd-adapter.ts -> server/documents/block-count.ts (value) x1",
  "server/index.ts -> server/documents/crash-saves.ts (value) x1",
  "server/index.ts -> server/documents/just-opened.ts (value) x1",
  "server/index.ts -> server/documents/open.ts (value) x1",
  // #2070: a parked local-model turn re-validates its captured Y.Doc against
  // the content generation the reloads bump — identity alone cannot see a
  // reload, which keeps the instance.
  "server/local-model/collaborator.ts -> server/documents/content-generation.ts (value) x1",
  "server/local-model/collaborator.ts -> server/documents/registry.ts (value) x1",
  "server/mcp/close-keep.ts -> server/documents/dirty.ts (value) x1",
  "server/mcp/close-keep.ts -> server/documents/keep-unsaved.ts (value) x1",
  "server/mcp/close-keep.ts -> server/documents/registry.ts (type) x1",
  "server/mcp/document-service.ts -> server/documents/dirty.ts (value) x1",
  // x2: document-service.ts both imports from the registry AND re-exports
  // fifteen of its symbols. That facade is why callers spent two units
  // importing registry symbols through document-service, which is what made
  // the open path look like it depended on a subsystem it does not touch.
  // The deduped version of this list could not see the second statement.
  "server/mcp/document-service.ts -> server/documents/registry.ts (value) x2",
  "server/mcp/document-service.ts -> server/documents/rename-blocked.ts (value) x1",
  "server/mcp/document.ts -> server/documents/open.ts (value) x1",
  // The reload family's four consumers, reaching it by its name on the seam.
  //
  // These four rows REPLACED six of the opposite shape
  // (`mcp/file-opener.ts -> documents/{autosave,registry,populate,
  // annotation-wiring,conflict,watcher}.ts`), whose written rationale was that
  // leaving the shared content machinery behind in `mcp/` would have made
  // `documents/` import back into `mcp/`. Unit 7c settled that differently and
  // better: the reload family moved INTO `documents/`, so those six are now
  // intra-directory calls that no inventory needs to sanction, and what crosses
  // the boundary is four consumers asking for a published entry point. The
  // direction reversed, and reversing it is the improvement.
  //
  // **It is a trade, not an equivalence, and the losing half is written down
  // here so nobody has to rediscover it.** Those six edges were inventoried
  // and are now pinned by nothing but the intra-`documents/` acyclicity check.
  // Concretely: any module inside `documents/` may now import and call any
  // reload-family symbol with zero constraint — adding
  // `import { resolveExternalConflict } from "./reload-family"` to `open.ts`
  // is green across every spec in this file and in `documents-open.test.ts`.
  // The entitlement inventory therefore covers strictly LESS area after 7c
  // than before. That was accepted because the six rows were sanctioning
  // `mcp/` reaching into `documents/`'s internals — a thing that should not
  // happen at all rather than a thing worth enumerating — while the four rows
  // that replaced them sanction the calls that genuinely cross a seam.
  //
  // Which symbols each may take is a separate, narrower question, kept in
  // `tests/server/documents-open.test.ts`'s SANCTIONED map.
  // A document's content as a new file (a `.pmd` copy, Save As on a `.pmd`):
  // whether a tab has the name, and the open of what was written.
  "server/mcp/new-file-tab.ts -> server/documents/open.ts (value) x1",
  "server/mcp/new-file-tab.ts -> server/documents/registry.ts (value) x1",
  "server/mcp/new-file-tab.ts -> server/documents/stranded-edits.ts (value) x1",
  // The .pmd copy of a .md file: the open original, and whether it is Tandem's own file.
  "server/mcp/pmd-copy.ts -> server/documents/editable-tier.ts (value) x1",
  "server/mcp/pmd-copy.ts -> server/documents/registry.ts (value) x1",
  // Whether the user has yet to hear that the saved file holds hidden text.
  "server/mcp/pmd-save-branch.ts -> server/documents/hidden-text-told.ts (value) x1",
  "server/mcp/pmd-save-branch.ts -> server/documents/pmd-comment-choice.ts (value) x1",
  "server/mcp/pmd-save-branch.ts -> server/documents/pmd-comments-in.ts (value) x1",
  "server/mcp/pmd-save-branch.ts -> server/documents/pmd-comments-out.ts (value) x1",
  "server/mcp/pmd-save-branch.ts -> server/documents/pmd-kept-answers.ts (value) x1",
  "server/mcp/restore-backup.ts -> server/documents/reload-family.ts (value) x1",
  "server/mcp/routes/backups.ts -> server/documents/reload-family.ts (value) x1",
  "server/mcp/routes/document-reload.ts -> server/documents/reload-family.ts (value) x1",
  "server/mcp/routes/external-conflict.ts -> server/documents/reload-family.ts (value) x1",
  // Settings > Replay tutorial (#2605): restores welcome.md's original text
  // through the family's write-and-reload core, then resets the seeds.
  "server/mcp/routes/pmd-comments.ts -> server/documents/pmd-comment-choice.ts (value) x1",
  "server/mcp/routes/pmd-comments.ts -> server/documents/registry.ts (value) x1",
  "server/mcp/routes/pmd-pages.ts -> server/documents/pmd-kept-answers.ts (value) x1",
  "server/mcp/routes/replay-tutorial.ts -> server/documents/reload-family.ts (value) x1",
  // document-service reaching in is the point of the conflict split: it read
  // `Y_MAP_EXTERNAL_CONFLICT` through a helper it owned, so the watcher had to
  // import document-service to ask a question about a map it writes itself.
  "server/mcp/document-service.ts -> server/documents/annotation-wiring.ts (value) x1",
  "server/mcp/document-service.ts -> server/documents/conflict.ts (value) x1",
  // ADR-057: `tandem_close` keeps the unsaved edits it discards as a backup,
  // and the close lives in document-service.
  "server/mcp/document-service.ts -> server/documents/keep-unsaved.ts (value) x1",
  // #2273: the read-only-file prompt, the conflict flag's sibling. Its state
  // is server memory the save path, close and the resolve route all consult.
  "server/mcp/document-service.ts -> server/documents/read-only-file.ts (value) x1",
  // #2619: what happens to a session whose document did not reopen, and the
  // copying out of the unsaved edits that failure would strand.
  "server/mcp/document-service.ts -> server/documents/restore-failure.ts (value) x1",
  // #2618: a save that leaves the file too large to open again says so.
  "server/mcp/document-service.ts -> server/documents/file-size-notice.ts (value) x1",
  "server/mcp/document-service.ts -> server/documents/stranded-edits.ts (value) x1",
  // The last run's tab order, read as the restore starts and applied as it opens.
  "server/mcp/document-service.ts -> server/documents/restore-window.ts (value) x1",
  "server/mcp/document-service.ts -> server/documents/tab-order.ts (value) x1",
  "server/mcp/document-service.ts -> server/documents/watcher.ts (value) x1",
  // The restore path, by its name on the seam. This edge replaced a dynamic
  // import whose only purpose was breaking the cycle; a static edge here is
  // the cycle being gone rather than deferred.
  "server/mcp/document-service.ts -> server/documents/open.ts (value) x1",
  // #2361: scratchpads left open come back beside the restored documents.
  "server/mcp/document-service.ts -> server/documents/scratchpad-session.ts (value) x1",
  // A .pmd's explicit save merges the body into the file on disk: the branch
  // of `saveDocumentToDisk` that lives beside it to keep that file in size.
  // The save catch reads `PmdSaveRefusal` itself, now that no `.docx` refusal shares the arm.
  "server/mcp/document-service.ts -> server/documents/forget-on-close.ts (value) x1",
  "server/mcp/document-service.ts -> server/documents/pmd-save.ts (value) x1",
  "server/mcp/pmd-save-branch.ts -> server/documents/conflict.ts (value) x1",
  "server/mcp/pmd-save-branch.ts -> server/documents/dirty.ts (value) x1",
  "server/mcp/pmd-save-branch.ts -> server/documents/pmd-save.ts (value) x1",
  "server/mcp/pmd-save-branch.ts -> server/documents/read-only-file.ts (value) x1",
  "server/mcp/pmd-save-branch.ts -> server/documents/registry.ts (type) x1",
  "server/mcp/presence-expiry.ts -> server/documents/registry.ts (value) x1",
  // Route infrastructure reaching the open seam, added by ADR-034 Unit 7b.
  // `send-open-result.ts` owns `sendOpenResult`, the one place the three open
  // routes project `OpenSuccess` onto the wire — the alternative was three
  // routes each importing `toWireResult` themselves, which is three edges
  // instead of one and three places to forget the projection.
  //
  // It is deliberately NOT in `_shared.ts`, where it first landed: every route
  // imports that module, so the edge below would be inherited by all of them
  // and pull `open.ts -> autosave.ts -> mcp/document-service.ts` into their
  // module init. `rename-route.test.ts` went red on exactly that. A leaf every
  // route imports has to stay a leaf, and this inventory is where a future
  // "just put it in _shared" would show up as a widened edge.
  "server/mcp/routes/send-open-result.ts -> server/documents/open.ts (value) x1",
  "server/mcp/routes/backups.ts -> server/documents/registry.ts (value) x1",
  "server/mcp/routes/compare.ts -> server/documents/registry.ts (value) x1",
  "server/mcp/routes/document-raw.ts -> server/documents/registry.ts (value) x1",
  "server/mcp/routes/document-reload.ts -> server/documents/registry.ts (value) x1",
  "server/mcp/routes/external-conflict.ts -> server/documents/registry.ts (value) x1",
  // A `[[link]]` is looked up for an open document named by id, and never for
  // one in Tandem's own folders, whose neighbors aren't the user's notes.
  "server/mcp/routes/asking-document.ts -> server/documents/editable-tier.ts (value) x1",
  "server/mcp/routes/asking-document.ts -> server/documents/registry.ts (value) x1",
  "server/mcp/routes/make-editable.ts -> server/documents/make-editable.ts (value) x1",
  "server/mcp/routes/read-only-file.ts -> server/documents/read-only-file.ts (value) x1",
  "server/mcp/routes/read-only-file.ts -> server/documents/registry.ts (value) x1",
  "server/mcp/routes/mode-release.ts -> server/documents/registry.ts (value) x1",
  "server/mcp/routes/open.ts -> server/documents/open.ts (value) x1",
  "server/mcp/routes/pmd-pages.ts -> server/documents/registry.ts (value) x1",
  "server/mcp/routes/pmd-pdf.ts -> server/documents/pmd-kept-answers.ts (value) x1",
  "server/mcp/routes/pmd-source.ts -> server/documents/markdown-source.ts (value) x1",
  "server/mcp/routes/pmd-source.ts -> server/documents/pmd-source.ts (value) x1",
  "server/mcp/routes/pmd-source.ts -> server/documents/registry.ts (value) x1",
  // The names of form answers waiting for a field to come back, so that a new
  // field does not take one of them.
  "server/mcp/routes/pmd-view.ts -> server/documents/pmd-kept-answers.ts (value) x1",
  "server/mcp/routes/pmd-view.ts -> server/documents/registry.ts (value) x1",
  // Replay tutorial opens welcome.md the way `POST /api/open` does (#2605).
  "server/mcp/routes/replay-tutorial.ts -> server/documents/open.ts (value) x1",
  "server/mcp/routes/scratchpad.ts -> server/documents/open.ts (value) x1",
  "server/mcp/routes/upload.ts -> server/documents/open.ts (value) x1",
  "server/mcp/routes/window-copy.ts -> server/documents/window-copy.ts (value) x1",
  // #2358 PR 5a-3: the published ownership state's republish, restore and guard.
  "server/ownership-publish.ts -> server/documents/registry.ts (value) x1",
  "server/startup-file.ts -> server/documents/open.ts (value) x1",
];

/**
 * The fan-out is the half that carried ADR-034's residue, and the residue is
 * now gone: `open.ts` had two rows naming `mcp/file-opener.ts` — the pipeline
 * that had not moved yet — and Unit 7a replaced them, then Unit 7c deleted
 * the target module outright. Zero rows name it today.
 */
const FAN_OUT = [
  "server/documents/dirty.ts -> server/yjs/provider.ts (value) x1",
  "server/documents/dirty.ts -> shared/constants.ts (value) x1",
  "server/documents/dirty.ts -> shared/origins.ts (value) x1",
  "server/documents/markdown-source.ts -> server/file-io/line-endings.ts (value) x1",
  "server/documents/markdown-source.ts -> server/file-io/markdown.ts (value) x1",
  "server/documents/markdown-source.ts -> shared/markdown-source.ts (value) x1",
  "server/documents/pmd-comment-choice.ts -> server/annotations/pmd-comment-store.ts (value) x1",
  "server/documents/pmd-comment-choice.ts -> shared/constants.ts (value) x1",
  "server/documents/pmd-comment-choice.ts -> shared/origins.ts (value) x1",
  "server/documents/pmd-comment-choice.ts -> shared/pmd/comments-state.ts (type) x1",
  "server/documents/pmd-comments-in.ts -> server/annotations/arbiter-merge.ts (value) x1",
  "server/documents/pmd-comments-in.ts -> server/annotations/doc-hash.ts (value) x1",
  "server/documents/pmd-comments-in.ts -> server/annotations/pmd-comment-store.ts (value) x1",
  "server/documents/pmd-comments-in.ts -> server/annotations/schema.ts (value) x1",
  "server/documents/pmd-comments-in.ts -> server/annotations/sync.ts (value) x1",
  "server/documents/pmd-comments-in.ts -> server/annotations/unread-envelope.ts (value) x1",
  "server/documents/pmd-comments-in.ts -> server/file-io/md-parse.ts (value) x1",
  "server/documents/pmd-comments-in.ts -> server/file-io/mdast-ydoc.ts (value) x1",
  "server/documents/pmd-comments-in.ts -> server/file-io/pmd-adapter.ts (value) x1",
  "server/documents/pmd-comments-in.ts -> server/file-io/pmd/comment-list.ts (type) x1",
  "server/documents/pmd-comments-in.ts -> server/file-io/pmd/save-error.ts (type) x1",
  "server/documents/pmd-comments-in.ts -> server/file-io/regular-file.ts (value) x1",
  "server/documents/pmd-comments-in.ts -> server/mcp/document-model.ts (value) x1",
  "server/documents/pmd-comments-in.ts -> server/notifications.ts (value) x1",
  "server/documents/pmd-comments-in.ts -> server/positions.ts (value) x1",
  "server/documents/pmd-comments-in.ts -> server/yjs/provider.ts (value) x1",
  "server/documents/pmd-comments-in.ts -> shared/constants.ts (value) x1",
  "server/documents/pmd-comments-in.ts -> shared/origins.ts (value) x1",
  "server/documents/pmd-comments-in.ts -> shared/pmd/path.ts (value) x1",
  "server/documents/pmd-comments-in.ts -> shared/positions/types.ts (value) x1",
  "server/documents/pmd-comments-in.ts -> shared/sanitize.ts (value) x1",
  "server/documents/pmd-comments-in.ts -> shared/types.ts (type) x1",
  "server/documents/pmd-comments-in.ts -> shared/utils.ts (value) x1",
  "server/documents/pmd-comments-out.ts -> server/annotations/pmd-comment-store.ts (type) x1",
  "server/documents/pmd-comments-out.ts -> server/annotations/projection.ts (value) x1",
  "server/documents/pmd-comments-out.ts -> server/file-io/pmd/comments-out.ts (type) x1",
  "server/documents/pmd-comments-out.ts -> server/mcp/document-model.ts (value) x1",
  "server/documents/pmd-comments-out.ts -> server/mode.ts (value) x1",
  "server/documents/pmd-comments-out.ts -> server/positions.ts (value) x1",
  "server/documents/pmd-comments-out.ts -> shared/client-attribution.ts (value) x1",
  "server/documents/pmd-comments-out.ts -> shared/constants.ts (value) x1",
  "server/documents/pmd-comments-out.ts -> shared/sanitize.ts (value) x1",
  "server/documents/pmd-comments-out.ts -> shared/types.ts (type) x1",
  "server/documents/forget-on-close.ts -> server/annotations/doc-hash.ts (value) x1",
  "server/documents/forget-on-close.ts -> server/annotations/key-identity.ts (value) x1",
  "server/documents/pmd-kept-answers.ts -> server/file-io/pmd/form-answers.ts (type) x1",
  "server/documents/pmd-kept-answers.ts -> server/notifications.ts (value) x1",
  "server/documents/pmd-kept-answers.ts -> shared/cross-basename.ts (value) x1",
  "server/documents/pmd-kept-answers.ts -> shared/utils.ts (value) x1",
  "server/documents/pmd-save.ts -> server/file-io/pmd/comments-out.ts (type) x1",
  "server/documents/pmd-save.ts -> server/file-io/regular-file.ts (value) x1",
  // What no window was there to hear is read again, and said, when one connects.
  "server/documents/hidden-text-told.ts -> server/file-io/index.ts (value) x1",
  "server/documents/hidden-text-told.ts -> server/file-io/pmd/hidden-text.ts (value) x1",
  "server/documents/hidden-text-told.ts -> server/file-io/regular-file.ts (value) x1",
  "server/documents/hidden-text-told.ts -> server/notifications.ts (value) x1",
  "server/documents/hidden-text-told.ts -> server/yjs/provider.ts (value) x1",
  "server/documents/hidden-text-told.ts -> shared/paths.ts (value) x1",
  "server/documents/hidden-text-told.ts -> shared/utils.ts (value) x1",
  "server/documents/populate.ts -> server/events/queue.ts (value) x1",
  "server/documents/populate.ts -> server/file-io/index.ts (value) x1",
  "server/documents/populate.ts -> server/notifications.ts (value) x1",
  "server/documents/populate.ts -> server/session/manager.ts (value) x1",
  "server/documents/populate.ts -> shared/constants.ts (value) x1",
  "server/documents/populate.ts -> shared/origins.ts (value) x1",
  "server/documents/populate.ts -> shared/utils.ts (value) x1",
  "server/documents/annotation-wiring.ts -> server/annotations/doc-hash.ts (value) x1",
  "server/documents/annotation-wiring.ts -> server/annotations/rename-recovery.ts (value) x1",
  "server/documents/annotation-wiring.ts -> server/annotations/store.ts (value) x1",
  "server/documents/annotation-wiring.ts -> server/annotations/sync.ts (value) x1",
  "server/documents/annotation-wiring.ts -> server/annotations/unread-envelope.ts (value) x1",
  "server/documents/annotation-wiring.ts -> server/startup-notices.ts (value) x1",
  // Why a document can't be renamed for the moment.
  "server/documents/reload-family.ts -> shared/markdown-source.ts (type) x1",
  "server/documents/rename-blocked.ts -> server/annotations/unread-envelope.ts (value) x1",
  "server/documents/annotation-wiring.ts -> server/events/file-sync-registry.ts (value) x1",
  "server/documents/annotation-wiring.ts -> server/events/queue.ts (value) x1",
  // #1800: the fallback-anchor repair helper. ONE statement covering both
  // symbols (collectAnnotations + refreshAllRanges re-exported from one
  // module), so the row stays x1; `map` is a parameter so no
  // shared/constants.ts row is added for it.
  "server/documents/annotation-wiring.ts -> server/mcp/annotations.ts (value) x1",
  "server/documents/annotation-wiring.ts -> server/notifications.ts (value) x1",
  // #1863: `annotationsById` names `Annotation` in its return type.
  "server/documents/annotation-wiring.ts -> shared/types.ts (type) x1",
  "server/documents/annotation-wiring.ts -> shared/utils.ts (value) x1",
  "server/documents/conflict.ts -> server/notifications.ts (value) x1",
  "server/documents/conflict.ts -> server/session/manager.ts (value) x1",
  "server/documents/conflict.ts -> shared/constants.ts (value) x1",
  "server/documents/conflict.ts -> shared/origins.ts (value) x1",
  "server/documents/conflict.ts -> shared/types.ts (type) x1",
  "server/documents/conflict.ts -> shared/utils.ts (value) x1",
  "server/documents/content-generation.ts -> shared/constants.ts (value) x1",
  "server/documents/read-only-file.ts -> server/file-watcher.ts (value) x1",
  "server/documents/read-only-file.ts -> server/notifications.ts (value) x1",
  "server/documents/read-only-file.ts -> shared/constants.ts (value) x1",
  "server/documents/read-only-file.ts -> shared/origins.ts (value) x1",
  "server/documents/read-only-file.ts -> shared/types.ts (type) x1",
  "server/documents/read-only-file.ts -> shared/utils.ts (value) x1",
  // TWO things in documents/ still reach document-service, and they leave
  // together or not at all. Autosave is why `ensureAutoSave` got its own
  // module instead of riding the open seam: leaving it in open.ts would have
  // put this edge back on the pipeline that just shed it. The reload family
  // brought the second one in with it (Unit 7c) for `canSaveToDisk` /
  // `saveDocumentToDisk` — a known, deliberate cost of that move, not a
  // regression. Both disappear when `autoSaveAllToDisk` moves out of
  // document-service; neither disappears before that.
  //
  // This comment read "Autosave is the ONLY thing" until 7c made it false.
  "server/documents/autosave.ts -> server/mcp/document-service.ts (value) x1",
  "server/documents/autosave.ts -> server/notifications.ts (value) x1",
  "server/documents/autosave.ts -> server/session/manager.ts (value) x1",
  // The reload family, moved here by Unit 7c. Eight of these eleven were new
  // edges OUT of documents/ that did not exist before, because the code that
  // makes them used to live in mcp/ — they are the accounting cost of turning
  // six inbound rows into four, and every one is one-directional.
  "server/documents/reload-family.ts -> server/file-io/doc-backup.ts (value) x1",
  "server/documents/reload-family.ts -> server/file-io/index.ts (value) x1",
  "server/documents/reload-family.ts -> server/file-io/line-endings.ts (value) x1",
  // `restoreWelcomeDocument` (#2605) resets the tutorial seeds after the
  // restore and saves the session, so a crash cannot restore resolved seeds.
  "server/documents/reload-family.ts -> server/mcp/tutorial-annotations.ts (value) x1",
  "server/documents/reload-family.ts -> server/mcp/document-service.ts (value) x1",
  "server/documents/reload-family.ts -> server/notifications.ts (value) x1",
  "server/documents/reload-family.ts -> server/platform.ts (value) x1",
  "server/documents/reload-family.ts -> server/session/manager.ts (value) x1",
  "server/documents/reload-family.ts -> server/yjs/provider.ts (value) x1",
  "server/documents/reload-family.ts -> shared/constants.ts (value) x1",
  "server/documents/reload-family.ts -> shared/origins.ts (value) x1",
  "server/documents/reload-family.ts -> shared/utils.ts (value) x1",
  "server/documents/autosave.ts -> server/yjs/provider.ts (value) x1",
  // ADR-057: keep the unsaved edits a Claude force-open, restore or close
  // would discard. The backup store, the format adapter that serializes the
  // edits as the next autosave would, the app-data root, and the notice.
  "server/documents/keep-unsaved.ts -> server/file-io/doc-backup.ts (value) x1",
  "server/documents/keep-unsaved.ts -> server/file-io/index.ts (value) x1",
  "server/documents/keep-unsaved.ts -> server/notifications.ts (value) x1",
  "server/documents/keep-unsaved.ts -> server/platform.ts (value) x1",
  "server/documents/keep-unsaved.ts -> shared/constants.ts (value) x1",
  "server/documents/keep-unsaved.ts -> shared/utils.ts (value) x1",
  "server/documents/autosave.ts -> shared/utils.ts (value) x1",
  "server/documents/open.ts -> server/file-io/index.ts (value) x1",
  "server/documents/open.ts -> server/annotations/key-identity.ts (value) x1",
  // #2400: the 8.3 short-name expansion `resolveAndValidatePath` runs after its
  // UNC screens. The only filesystem behaviour that change added.
  "server/documents/open.ts -> server/file-io/short-names.ts (value) x1",
  // Its path screens: the prefix, and where a link in the path leads.
  "server/documents/open.ts -> server/file-io/screened-real-path.ts (value) x1",
  // Two edges from the seam back into mcp/, both ADR-034 residue: format
  // detection/id derivation, and the welcome-doc tutorial annotations.
  "server/documents/open.ts -> server/mcp/document-model.ts (value) x1",
  "server/documents/open.ts -> server/mcp/tutorial-annotations.ts (value) x1",
  // #1800: the authorship relRange re-mint runs inside the clone transact in
  // open.ts (it cannot be laundered through the annotation-wiring row:
  // mcp/annotations.ts re-exports everything EXCEPT anchoredRange).
  "server/documents/open.ts -> server/positions.ts (value) x1",
  "server/documents/open.ts -> server/rel-pos-flat.ts (value) x1",
  "server/documents/open.ts -> server/session/manager.ts (value) x1",
  "server/documents/open.ts -> server/yjs/provider.ts (value) x1",
  "server/documents/open.ts -> shared/constants.ts (value) x1",
  "server/documents/open.ts -> shared/cross-basename.ts (value) x1",
  "server/documents/open.ts -> shared/origins.ts (value) x1",
  "server/documents/open.ts -> shared/paths.ts (value) x1",
  "server/documents/open.ts -> shared/types.ts (type) x1",
  "server/documents/open.ts -> shared/windows-path-safety.ts (value) x1",
  // #1982: the sync-state limit. `sync-state-cap.ts` measures and refuses
  // (populate, the watcher reload and the restore pre-write check import it).
  // `block-count.ts` is its pure pre-parse lower bound.
  // `open-state-cap.ts` is the open paths' half: the admission, the session
  // pre-check and the refusal cleanup (it took `evictPartialDocStateAndAuthorship`
  // out of `open.ts`, hence its constants/origins rows).
  "server/documents/block-count.ts -> server/file-io/index.ts (type) x1",
  // #2621 review: an over-limit session's edits are kept as
  // a backup (the adapter serializes them, a notice says where they went).
  // Whether a file is in the install folder, by name.
  "server/documents/editable-tier.ts -> server/file-io/path-below.ts (value) x1",
  "server/documents/editable-tier.ts -> server/file-io/short-names.ts (value) x1",
  "server/documents/editable-tier.ts -> server/mcp/repo-files.ts (value) x1",
  "server/documents/editable-tier.ts -> server/platform.ts (value) x1",
  "server/documents/editable-tier.ts -> shared/constants.ts (value) x1",
  "server/documents/editable-tier.ts -> shared/editable-tier.ts (type) x1",
  "server/documents/make-editable.ts -> server/file-io/line-endings.ts (value) x1",
  "server/documents/make-editable.ts -> server/file-io/markdown.ts (value) x1",
  "server/documents/make-editable.ts -> server/notifications.ts (value) x1",
  "server/documents/make-editable.ts -> server/session/manager.ts (value) x1",
  "server/documents/make-editable.ts -> server/yjs/provider.ts (value) x1",
  "server/documents/make-editable.ts -> shared/constants.ts (value) x1",
  "server/documents/make-editable.ts -> shared/editable-tier.ts (type) x1",
  "server/documents/make-editable.ts -> shared/origins.ts (value) x1",
  "server/documents/make-editable.ts -> shared/utils.ts (value) x1",
  "server/documents/open-state-cap.ts -> server/notifications.ts (value) x1",
  "server/documents/open-state-cap.ts -> server/session/manager.ts (value) x1",
  "server/documents/open-state-cap.ts -> server/yjs/provider.ts (value) x1",
  "server/documents/open-state-cap.ts -> shared/constants.ts (value) x1",
  "server/documents/open-state-cap.ts -> shared/origins.ts (value) x1",
  "server/documents/open-state-cap.ts -> shared/utils.ts (value) x1",
  // #2619: a document that no longer reopens. Its session's unsaved edits are
  // read in the parse worker, kept as a backup, and the user is told once.
  "server/documents/restore-failure.ts -> server/session/manager.ts (value) x1",
  "server/documents/restore-failure.ts -> server/mcp/document-model.ts (value) x1",
  "server/documents/file-size-notice.ts -> server/notifications.ts (value) x1",
  "server/documents/file-size-notice.ts -> shared/constants.ts (value) x1",
  "server/documents/file-size-notice.ts -> shared/utils.ts (value) x1",
  "server/documents/open-state-cap.ts -> server/file-io/md-parse.ts (value) x1",
  "server/documents/stranded-edits.ts -> server/annotations/store.ts (value) x1",
  "server/documents/stranded-edits.ts -> server/file-io/doc-backup.ts (value) x1",
  "server/documents/stranded-edits.ts -> server/file-io/md-parse.ts (value) x1",
  "server/documents/stranded-edits.ts -> server/mcp/document-model.ts (value) x1",
  "server/documents/stranded-edits.ts -> server/notifications.ts (value) x1",
  "server/documents/stranded-edits.ts -> server/platform.ts (value) x1",
  "server/documents/stranded-edits.ts -> server/session/manager.ts (value) x1",
  "server/documents/stranded-edits.ts -> server/session/session-sweep.ts (value) x1",
  "server/documents/stranded-edits.ts -> server/shutdown-state.ts (value) x1",
  "server/documents/stranded-edits.ts -> server/startup-notices.ts (value) x1",
  "server/documents/stranded-edits.ts -> shared/constants.ts (value) x1",
  "server/documents/stranded-edits.ts -> shared/redact-user-paths.ts (value) x1",
  "server/documents/stranded-edits.ts -> shared/types.ts (type) x1",
  "server/documents/stranded-edits.ts -> shared/utils.ts (value) x1",
  // PR 2816 review: a file closed at the model-6 upgrade has no session, so its
  // old text is read from the file and checked against the envelope's hash.
  // Places a closed file's comments by the text kept in its annotation file,
  // so it reads that file's field, the document's flat text and the resolver.
  "server/documents/closed-file-anchors.ts -> server/annotations/anchor-text.ts (value) x1",
  "server/documents/closed-file-anchors.ts -> server/annotations/doc-hash.ts (value) x1",
  "server/documents/closed-file-anchors.ts -> server/annotations/schema.ts (type) x1",
  "server/documents/closed-file-anchors.ts -> server/mcp/document-model.ts (value) x1",
  "server/documents/closed-file-anchors.ts -> server/positions.ts (value) x1",
  "server/documents/closed-file-anchors.ts -> shared/constants.ts (value) x1",
  "server/documents/closed-file-anchors.ts -> shared/sanitize.ts (value) x1",
  "server/documents/closed-file-anchors.ts -> shared/types.ts (type) x1",
  "server/documents/stale-session-anchors.ts -> server/annotations/doc-hash.ts (value) x1",
  "server/documents/stale-session-anchors.ts -> server/annotations/schema.ts (value) x1",
  "server/documents/stale-session-anchors.ts -> server/annotations/store.ts (value) x1",
  "server/documents/stale-session-anchors.ts -> server/file-io/line-endings.ts (value) x1",
  "server/documents/stale-session-anchors.ts -> server/file-io/markdown.ts (value) x1",
  "server/documents/stale-session-anchors.ts -> server/file-io/md-parse.ts (value) x1",
  // What a `.pmd` table's cells lost before model revision 8: the file read as it
  // was then, and put back in a restored session.
  "server/documents/pmd-older-cells.ts -> server/file-io/pmd-adapter.ts (value) x1",
  "server/documents/pmd-older-cells.ts -> shared/origins.ts (value) x1",
  "server/documents/pmd-refill-cells.ts -> server/file-io/pmd-adapter.ts (value) x1",
  "server/documents/pmd-refill-cells.ts -> server/file-io/regular-file.ts (value) x1",
  "server/documents/pmd-refill-cells.ts -> server/session/older-cells-owed.ts (value) x1",
  "server/documents/pmd-refill-cells.ts -> server/startup-notices.ts (value) x1",
  "server/documents/pmd-refill-cells.ts -> shared/constants.ts (value) x1",
  "server/documents/pmd-refill-cells.ts -> shared/origins.ts (value) x1",
  "server/documents/pmd-refill-cells.ts -> shared/pmd/block-digest.ts (value) x1",
  "server/documents/pmd-refill-cells.ts -> shared/types.ts (type) x1",
  "server/documents/stale-session-anchors.ts -> server/mcp/document-model.ts (value) x1",
  "server/documents/stale-session-anchors.ts -> server/session/manager.ts (value) x1",
  "server/documents/stale-session-anchors.ts -> shared/math/scan.ts (value) x1",
  "server/documents/stale-session-anchors.ts -> shared/origins.ts (value) x1",
  "server/documents/stale-session-anchors.ts -> shared/types.ts (type) x1",
  // The direct-edits review and #1517: the recorded edits, the colours carried
  // over a content swap, and the record a closed file leaves beside the sessions.
  "server/documents/attribution.ts -> server/mcp/document-model.ts (value) x1",
  "server/documents/attribution.ts -> shared/constants.ts (value) x1",
  "server/documents/attribution.ts -> shared/direct-edits/locate.ts (value) x1",
  "server/documents/attribution.ts -> shared/direct-edits/record.ts (value) x1",
  "server/documents/attribution.ts -> shared/positions/types.ts (value) x1",
  "server/documents/attribution.ts -> shared/positions/ydoc.ts (value) x1",
  "server/documents/attribution.ts -> shared/types.ts (value) x1",
  "server/documents/attribution.ts -> shared/utils.ts (value) x1",
  "server/documents/closed-attribution.ts -> server/annotations/doc-hash.ts (value) x1",
  "server/documents/closed-attribution.ts -> server/annotations/store.ts (value) x1",
  "server/documents/closed-attribution.ts -> server/file-io/index.ts (value) x1",
  "server/documents/closed-attribution.ts -> server/file-io/private-dir.ts (value) x1",
  "server/documents/closed-attribution.ts -> server/file-io/reaper.ts (value) x1",
  "server/documents/closed-attribution.ts -> server/mcp/document-model.ts (value) x1",
  "server/documents/closed-attribution.ts -> server/platform.ts (value) x1",
  "server/documents/closed-attribution.ts -> server/session/manager.ts (value) x1",
  "server/documents/closed-attribution.ts -> shared/constants.ts (value) x1",
  "server/documents/closed-attribution.ts -> shared/direct-edits/record.ts (value) x1",
  "server/documents/closed-attribution.ts -> shared/origins.ts (value) x1",
  "server/documents/closed-attribution.ts -> shared/types.ts (type) x1",
  "server/documents/detached-notice.ts -> server/notifications.ts (value) x1",
  "server/documents/detached-notice.ts -> shared/constants.ts (value) x1",
  "server/documents/detached-notice.ts -> shared/detached.ts (value) x1",
  "server/documents/detached-notice.ts -> shared/types.ts (type) x1",
  "server/documents/detached-notice.ts -> shared/utils.ts (value) x1",
  "server/documents/direct-edits.ts -> server/yjs/provider.ts (value) x1",
  "server/documents/direct-edits.ts -> shared/constants.ts (value) x1",
  "server/documents/direct-edits.ts -> shared/direct-edits/locate.ts (value) x1",
  "server/documents/direct-edits.ts -> shared/direct-edits/record.ts (value) x1",
  "server/documents/direct-edits.ts -> shared/origins.ts (value) x1",
  "server/documents/direct-edits.ts -> shared/positions/ydoc.ts (value) x1",
  "server/documents/direct-edits.ts -> shared/utils.ts (value) x1",
  "server/documents/direct-edits.ts -> shared/yjs-state-size.ts (value) x1",
  "server/documents/review-choice.ts -> server/session/manager.ts (value) x1",
  "server/documents/review-choice.ts -> shared/constants.ts (value) x1",
  "server/documents/sync-state-cap.ts -> server/file-io/index.ts (value) x1",
  // #2610: the parse refusals' reasons join the FILE_TOO_LARGE reason union.
  "server/documents/sync-state-cap.ts -> server/file-io/md-parse.ts (type) x1",
  "server/documents/sync-state-cap.ts -> server/yjs/provider.ts (value) x1",
  "server/documents/sync-state-cap.ts -> shared/constants.ts (value) x1",
  "server/documents/sync-state-cap.ts -> shared/origins.ts (value) x1",
  "server/documents/watcher.ts -> server/events/queue.ts (value) x1",
  "server/documents/watcher.ts -> server/file-io/index.ts (value) x1",
  "server/documents/watcher.ts -> server/file-watcher.ts (value) x1",
  "server/documents/watcher.ts -> server/notifications.ts (value) x1",
  "server/documents/watcher.ts -> server/yjs/provider.ts (value) x1",
  "server/documents/watcher.ts -> shared/constants.ts (value) x1",
  "server/documents/watcher.ts -> shared/origins.ts (value) x1",
  "server/documents/watcher.ts -> shared/utils.ts (value) x1",
  // #2269: the reload remap. It took over the watcher's annotation pass (the
  // re-anchor and the snapshot relocation), and with it the watcher's edges to
  // the annotation hash, the migration log and the position module. It reads
  // `sanitizeAnnotation` from `shared/sanitize.ts` directly, so the watcher's
  // old `-> mcp/annotations.ts` edge is gone rather than moved.
  "server/documents/reload-remap.ts -> server/annotations/anchor-text.ts (value) x1",
  "server/documents/reload-remap.ts -> server/annotations/doc-hash.ts (value) x1",
  "server/documents/reload-remap.ts -> server/annotations/key-identity.ts (value) x1",
  "server/documents/reload-remap.ts -> server/annotations/legacy-envelope.ts (value) x1",
  "server/documents/reload-remap.ts -> server/annotations/migration-log.ts (value) x1",
  // One of SIX edges out of documents/ that point back at mcp/, and the
  // reason this list is phrased as residue rather than as a contract. Count
  // them from the rows rather than trusting this number — it has been wrong
  // twice: `open.ts -> mcp/document-model.ts`, `open.ts ->
  // mcp/tutorial-annotations.ts`, `autosave.ts -> mcp/document-service.ts`,
  // `reload-family.ts -> mcp/document-service.ts` (Unit 7c) and this one. #1752
  // added it on the watcher, which hoisted one `extractText` for its
  // per-annotation loop; the remap inherited it, and also reads the old text's
  // break list (`extractTextWithBreaks`) to snapshot a record it detaches. It
  // is a read of the same flat projection `positions.ts` already imports from
  // `mcp/document-model.ts`. #2269 retired the sixth, `watcher.ts ->
  // mcp/annotations.ts` (annotation sanitization, which now comes from
  // `shared/`).
  "server/documents/reload-remap.ts -> server/mcp/document-model.ts (value) x1",
  "server/documents/reload-remap.ts -> server/positions.ts (value) x1",
  "server/documents/reload-remap.ts -> shared/constants.ts (value) x1",
  "server/documents/reload-remap.ts -> shared/positions/types.ts (value) x1",
  "server/documents/reload-remap.ts -> shared/sanitize.ts (value) x1",
  "server/documents/reload-remap.ts -> shared/snapshot.ts (value) x1",
  "server/documents/reload-remap.ts -> shared/surrogates.ts (value) x1",
  "server/documents/reload-remap.ts -> shared/types.ts (type) x1",
  // Text a reload took away, found again by the one that brings it back (1.5).
  "server/documents/touched-hunks.ts -> shared/detached.ts (value) x1",
  "server/documents/touched-hunks.ts -> shared/surrogates.ts (value) x1",
  "server/documents/touched-hunks.ts -> shared/cuts-word.ts (value) x1",
  "server/documents/touched-hunks.ts -> shared/positions/types.ts (value) x1",
  "server/documents/touched-hunks.ts -> shared/snapshot.ts (value) x1",
  "server/documents/touched-hunks.ts -> shared/types.ts (type) x1",
  // #2400: moving records stored under a short spelling's key to the long
  // spelling's. It touches the session and annotation-envelope stores through
  // one move function each, and nothing else.
  // .pmd (PR 2): the explicit save and the restore that never writes the file.
  "server/documents/pmd-restore.ts -> server/file-io/doc-backup.ts (value) x1",
  "server/documents/pmd-restore.ts -> server/file-io/index.ts (type) x1",
  "server/documents/pmd-restore.ts -> server/file-io/md-parse.ts (value) x1",
  "server/documents/pmd-restore.ts -> server/file-io/pmd-adapter.ts (value) x1",
  "server/documents/pmd-restore.ts -> server/file-io/pmd/container.ts (value) x1",
  "server/documents/pmd-restore.ts -> server/file-io/pmd/form-answers.ts (value) x1",
  "server/documents/pmd-restore.ts -> server/platform.ts (value) x1",
  "server/documents/pmd-restore.ts -> server/yjs/provider.ts (value) x1",
  "server/documents/pmd-restore.ts -> shared/constants.ts (value) x1",
  // Keep a .pmd's recorded page layout across a save.
  "server/documents/pmd-save-layout.ts -> server/file-io/md-parse-worker.ts (type) x1",
  "server/documents/pmd-save-layout.ts -> server/file-io/pmd-record.ts (value) x1",
  "server/documents/pmd-save-layout.ts -> server/file-io/pmd/container.ts (value) x1",
  "server/documents/pmd-save-layout.ts -> server/file-io/pmd/record-layout.ts (value) x1",
  // Where a refused .pmd save stopped, as flat offsets (#2799).
  "server/documents/pmd-save-spot.ts -> server/file-io/mdast-ydoc.ts (value) x1",
  "server/documents/pmd-save-spot.ts -> server/file-io/pmd/save-error.ts (type) x1",
  "server/documents/pmd-save-spot.ts -> server/mcp/document-model.ts (value) x1",
  "server/documents/pmd-save-spot.ts -> shared/pmd/space.ts (value) x1",
  "server/documents/pmd-save.ts -> server/file-io/doc-backup.ts (value) x1",
  "server/documents/pmd-save.ts -> server/file-io/index.ts (value) x1",
  "server/documents/pmd-save.ts -> server/file-io/md-parse-worker.ts (type) x1",
  "server/documents/pmd-save.ts -> server/file-io/md-parse.ts (value) x1",
  "server/documents/pmd-save.ts -> server/file-io/mdast-ydoc.ts (value) x1",
  "server/documents/pmd-save.ts -> server/file-io/pmd-adapter.ts (value) x1",
  "server/documents/pmd-save.ts -> server/file-io/pmd/file.ts (type) x1",
  "server/documents/pmd-save.ts -> server/file-io/pmd/form-answers.ts (type) x1",
  "server/documents/pmd-save.ts -> server/file-watcher.ts (value) x1",
  "server/documents/pmd-save.ts -> server/platform.ts (value) x1",
  "server/documents/pmd-save.ts -> server/session/older-cells-owed.ts (value) x1",
  "server/documents/pmd-save.ts -> server/yjs/provider.ts (value) x1",
  "server/documents/pmd-save.ts -> shared/constants.ts (value) x1",
  "server/documents/pmd-source.ts -> server/notifications.ts (value) x1",
  "server/documents/pmd-source.ts -> shared/cross-basename.ts (value) x1",
  "server/documents/pmd-source.ts -> shared/utils.ts (value) x1",
  "server/documents/pmd-source.ts -> server/file-io/doc-backup.ts (value) x1",
  "server/documents/pmd-source.ts -> server/file-io/index.ts (value) x1",
  "server/documents/pmd-source.ts -> server/file-io/md-parse-worker.ts (type) x1",
  "server/documents/pmd-source.ts -> server/file-io/md-parse.ts (value) x1",
  "server/documents/pmd-source.ts -> server/file-io/mdast-ydoc.ts (value) x1",
  "server/documents/pmd-source.ts -> server/file-io/pmd-adapter.ts (value) x1",
  "server/documents/pmd-source.ts -> server/file-io/pmd-pages.ts (value) x1",
  "server/documents/pmd-source.ts -> server/file-io/pmd/container.ts (value) x1",
  "server/documents/pmd-source.ts -> server/file-io/pmd/form-answers.ts (type) x1",
  "server/documents/pmd-source.ts -> server/file-io/pmd/source-check.ts (value) x1",
  "server/documents/pmd-source.ts -> server/file-io/regular-file.ts (value) x1",
  "server/documents/pmd-source.ts -> server/platform.ts (value) x1",
  "server/documents/pmd-source.ts -> server/session/older-cells-owed.ts (value) x1",
  "server/documents/pmd-source.ts -> server/yjs/content-changes.ts (value) x1",
  "server/documents/pmd-source.ts -> server/yjs/provider.ts (value) x1",
  "server/documents/pmd-source.ts -> shared/constants.ts (value) x1",
  "server/documents/pmd-source.ts -> shared/markdown-source.ts (type) x1",
  "server/documents/pmd-source.ts -> shared/origins.ts (value) x1",
  "server/documents/pmd-source.ts -> shared/pmd/source-check.ts (value) x1",
  "server/documents/replace-content.ts -> server/file-io/doc-backup.ts (value) x1",
  "server/documents/replace-content.ts -> server/file-io/index.ts (value) x1",
  "server/documents/replace-content.ts -> server/file-watcher.ts (value) x1",
  "server/documents/replace-content.ts -> server/platform.ts (value) x1",
  "server/documents/replace-content.ts -> server/yjs/provider.ts (value) x1",
  "server/documents/replace-content.ts -> shared/constants.ts (value) x1",
  "server/documents/replace-content.ts -> shared/origins.ts (value) x1",
  "server/documents/short-name-records.ts -> server/annotations/doc-hash.ts (value) x1",
  // #2009: the boot sweep's trimmed file under the long key is no obstacle to
  // the move. `isSweepTrimmed` recognises it, and `unionTombstones` (rename
  // recovery's own merge of two files' tombstones) carries its records over.
  "server/documents/short-name-records.ts -> server/annotations/orphan-sweep.ts (value) x1",
  "server/documents/short-name-records.ts -> server/annotations/pmd-comment-store.ts (value) x1",
  "server/documents/short-name-records.ts -> server/annotations/rename-recovery.ts (value) x1",
  // #2362: the shape of the callback `wireAnnotationStore` hands to that module.
  "server/documents/stale-session-anchors.ts -> server/annotations/rename-recovery.ts (type) x1",
  // The four below serve one check: was the moved annotation file fully loaded
  // into the document, so that rewriting it cannot drop anything.
  "server/documents/short-name-records.ts -> server/annotations/schema.ts (value) x1",
  "server/documents/short-name-records.ts -> server/annotations/store.ts (value) x1",
  "server/documents/short-name-records.ts -> server/annotations/sync.ts (value) x1",
  "server/documents/short-name-records.ts -> server/events/queue.ts (value) x1",
  "server/documents/short-name-records.ts -> server/session/manager.ts (value) x1",
  "server/documents/short-name-records.ts -> shared/constants.ts (value) x1",
  // #2837: what a window held when the server restarted: its text kept like any
  // discarded edit, its unsent comments written onto the live document.
  "server/documents/window-copy.ts -> server/annotations/key-identity.ts (value) x1",
  "server/documents/window-copy.ts -> server/annotations/pick-winner.ts (value) x1",
  "server/documents/window-copy.ts -> server/annotations/schema.ts (value) x1",
  "server/documents/window-copy.ts -> server/annotations/sync.ts (value) x1",
  "server/documents/window-copy.ts -> server/events/file-sync-registry.ts (value) x1",
  "server/documents/window-copy.ts -> server/file-io/index.ts (value) x1",
  "server/documents/window-copy.ts -> server/mcp/document-model.ts (value) x1",
  "server/documents/window-copy.ts -> server/yjs/provider.ts (value) x1",
  "server/documents/window-copy.ts -> shared/constants.ts (value) x1",
  "server/documents/window-copy.ts -> shared/origins.ts (value) x1",
  "server/documents/window-copy.ts -> shared/paths.ts (value) x1",
  "server/documents/window-copy.ts -> shared/window-copy.ts (type) x1",
  // #2361: a scratchpad's session is its only copy, so it is saved within
  // seconds of a change and reopened at startup, with its replies' trust.
  "server/documents/open.ts -> server/annotations/thread-answers-trust.ts (value) x1",
  // #2900: which files were opened only seconds ago, and the ones startup then leaves closed.
  "server/documents/just-opened.ts -> server/annotations/store.ts (value) x1",
  "server/documents/just-opened.ts -> server/file-io/publish-file.ts (value) x1",
  "server/documents/just-opened.ts -> server/platform.ts (value) x1",
  "server/documents/just-opened.ts -> shared/paths.ts (value) x1",
  "server/documents/not-reopened.ts -> server/session/manager.ts (value) x1",
  "server/documents/not-reopened.ts -> server/startup-notices.ts (value) x1",
  "server/documents/not-reopened.ts -> shared/constants.ts (value) x1",
  "server/documents/not-reopened.ts -> shared/utils.ts (value) x1",
  "server/documents/crash-saves.ts -> server/annotations/store.ts (value) x1",
  "server/documents/crash-saves.ts -> server/platform.ts (value) x1",
  "server/documents/crash-saves.ts -> server/session/manager.ts (value) x1",
  "server/documents/crash-saves.ts -> server/shutdown-state.ts (value) x1",
  "server/documents/restore-window.ts -> server/session/manager.ts (type) x1",
  "server/documents/crash-saves.ts -> server/yjs/provider.ts (value) x1",
  "server/documents/crash-saves.ts -> shared/constants.ts (value) x1",
  "server/documents/crash-saves.ts -> shared/paths.ts (value) x1",
  "server/documents/scratchpad-saves.ts -> server/session/manager.ts (value) x1",
  "server/documents/scratchpad-saves.ts -> server/yjs/provider.ts (value) x1",
  "server/documents/scratchpad-saves.ts -> shared/constants.ts (value) x1",
  "server/documents/scratchpad-saves.ts -> shared/paths.ts (value) x1",
  "server/documents/scratchpad-session.ts -> server/annotations/key-identity.ts (value) x1",
  "server/documents/scratchpad-session.ts -> server/annotations/store.ts (value) x1",
  "server/documents/scratchpad-session.ts -> server/platform.ts (value) x1",
  "server/documents/scratchpad-session.ts -> server/session/manager.ts (value) x1",
  "server/documents/scratchpad-session.ts -> server/startup-notices.ts (value) x1",
  "server/documents/scratchpad-session.ts -> shared/paths.ts (value) x1",
  "server/documents/scratchpad-session.ts -> shared/utils.ts (value) x1",
  "server/documents/scratchpad-session.ts -> server/yjs/provider.ts (value) x1",
  // #2358 PR 5a-3: each published entry's owner fields (`publishedOwnerFields`,
  // undefined while ownership is off). The ownership module never imports back.
  "server/documents/registry.ts -> server/ownership/published.ts (value) x1",
  "server/documents/registry.ts -> server/yjs/provider.ts (value) x1",
  "server/documents/registry.ts -> shared/constants.ts (value) x1",
  "server/documents/registry.ts -> shared/origins.ts (value) x1",
];

describe("stripComments", () => {
  // Checked directly rather than through the graph. Both cases below were live
  // defects in the two-regex version this replaced, and NEITHER is observable
  // downstream: a swallowed import removes an edge, which looks exactly like a
  // module that simply does not import that thing, and an invented edge only
  // surfaces if it happens to cross the boundary. The helper is the only place
  // they are visible, so it is the place to assert them.

  it("a string containing a block-comment opener does not open a comment", () => {
    const src = [
      'const glob = "docs/*";',
      'import { x } from "../documents/open.js";',
      "/** a real doc comment */",
    ].join("\n");

    expect(
      stripComments(src),
      "the block pass used to run first, so this string opened a comment that ran to the file's next terminator and blanked every import between — and the graph then read as complete",
    ).toContain('from "../documents/open.js"');
  });

  it("a // inside a string neither survives as code nor blanks its line", () => {
    const src = "const s = \"a://import { z } from '../documents/open.js'\";\nconst after = 1;";
    const out = stripComments(src);

    expect(out, "the string's contents must not be readable as an import").not.toContain(
      "import { z }",
    );
    expect(out, "and the [^:] guard that used to protect https:// must not be needed").toContain(
      "const after = 1;",
    );
  });

  it("preserves offsets, so blanking cannot shift what follows", () => {
    const src = "// note\nimport { x } from './y.js';";
    expect(stripComments(src)).toHaveLength(src.length);
    expect(stripComments(src)).toContain("import { x }");
  });
});

describe("the documents/ boundary is an inventory", () => {
  const { edges, unresolved } = buildGraph();
  const files = sourceFiles();

  it("scans every source file type present under src/", () => {
    // The census guard has had this control for a while; this one did not,
    // which is the more dangerous of the two arrangements only because the
    // census guard's version *passed against its own defect* (it lowercased
    // in the control while matching case-sensitively in the walk). A missing
    // control at least does not vouch for anything.
    //
    // `.css` is listed as non-code rather than swept: it cannot hold an
    // import edge, which is the only thing this file inventories. `.md` is
    // the colocated CLAUDE.md files (ADR-058, amended 2026-11-28): prose, no
    // import edge either. `.json` is data (`src/cli/node-security-floors.json`,
    // #2305): it is imported, but cannot import anything itself.
    const NON_CODE = [".css", ".md", ".json"];
    // A RAW walk, deliberately not `sourceFiles()` — that one is already
    // filtered by the very predicate under test, so deriving the control
    // from it would make it agree with the filter by construction.
    const present = new Set<string>();
    const walkAll = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) walkAll(full);
        else present.add(extname(name).toLowerCase());
      }
    };
    walkAll(SRC);
    const unswept = [...present].filter(
      (e) => !hasExtension(`x${e}`, SOURCE_EXTENSIONS) && !NON_CODE.includes(e),
    );
    expect(
      unswept,
      `file types under src/ that this inventory never opens: ${unswept}. Add ` +
        `them to SOURCE_EXTENSIONS, or to NON_CODE if they cannot hold an import.`,
    ).toEqual([]);
    expect(present.has(".ts"), "control: src/ holds .ts at all").toBe(true);
  });

  it("the extension filter is case-insensitive, so a rename cannot hide a module", () => {
    // The negative control for the fix above. A half-fix — lowercasing in one
    // place and not the other — passes the sweep-size control and fails here.
    expect(isSourceFile("Bypass.TS"), "an uppercased .ts must still be swept").toBe(true);
    expect(isSourceFile("Widget.SVELTE")).toBe(true);
    expect(isSourceFile("types.D.TS"), "a declaration file is still excluded").toBe(false);
    expect(isSourceFile("notes.md"), "control: the filter still rejects").toBe(false);
  });

  it("the sweep and the resolver both actually did something", () => {
    // Every assertion in this file is of the "found nothing unexpected" family,
    // and all of them are satisfied by a sweep that found nothing at all.
    expect(files.length, "control: the walk found the source tree").toBeGreaterThan(400);
    expect(files, "control: the boundary's own module is in scope").toContain(
      "server/documents/open.ts",
    );
    expect(edges.length, "control: the parser produced edges, not just files").toBeGreaterThan(
      1000,
    );
    expect(
      unresolved,
      "the resolver could not place these specifiers — fail closed rather than skip them, or the graph is quietly incomplete",
    ).toEqual([]);
  });

  it("the alias table matches tsconfig, and every alias maps into src/", () => {
    // Derivation alone is not enough: an alias pointing outside `src/` would
    // resolve to a path this walker never lists, so the edge disappears just as
    // quietly as an unhandled one.
    expect(ALIASES.length, "control: tsconfig still declares path aliases").toBeGreaterThan(0);
    for (const [from, to] of ALIASES) {
      expect(
        from.startsWith("@"),
        `${from} is not an alias spelling this resolver understands`,
      ).toBe(true);
      expect(
        sourceFiles().some((f) => f.startsWith(to)),
        `alias ${from} maps to ${to}, which is not under src/ — edges through it would vanish from this graph`,
      ).toBe(true);
    }
  });

  it("the resolver can still see a cycle it is not looking for", () => {
    // If the `.js -> .ts` mapping or the alias table breaks, every sweep above
    // reports a clean bill of health. So pin a known, unrelated, deliberately
    // unfixed cycle: this pair must remain mutually reachable.
    const has = (from: string, to: string) =>
      edges.some((e) => e.from === from && e.to === to && e.kind !== "dynamic");
    expect(
      has("server/file-io/markdown.ts", "server/file-io/mdast-ydoc.ts") &&
        has("server/file-io/mdast-ydoc.ts", "server/file-io/markdown.ts"),
      "control: the detector still resolves a known mutual import — if this went false the resolver stopped resolving, and every other assertion here passes vacuously",
    ).toBe(true);
  });

  it("only these modules reach into documents/", () => {
    const actual = tally(
      edges.filter((e) => e.to.startsWith(DOCUMENTS) && !e.from.startsWith(DOCUMENTS)),
    );
    expect(
      actual,
      "a module reaching into documents/ must be written down here — and a row that DISAPPEARS is equally a change, which is why this is an exact set rather than a subset check",
    ).toEqual([...FAN_IN].sort());
  });

  it("documents/ reaches out only to these", () => {
    const actual = tally(
      edges.filter((e) => e.from.startsWith(DOCUMENTS) && !e.to.startsWith(DOCUMENTS)),
    );
    expect(
      actual,
      "ADR-034's residue lives in this list: every edge out of documents/ that is not yet where it belongs",
    ).toEqual([...FAN_OUT].sort());
  });

  it("nothing in src/ imports the test-only registry seam", () => {
    // The one module under documents/ that is SUPPOSED to have no namer, so the
    // sweep below has to skip it. Asserting the reason turns an unchecked
    // carve-out into a control — and a src module reaching for the unsafe
    // registry primitives is exactly the breach worth catching.
    // `registry-primitive-containment.test.ts` holds the same line from the
    // symbol side.
    expect(
      edges.filter((e) => e.to === TESTING_SEAM).map(format),
      "registry-testing.ts is reachable only from tests; see registry.ts's note on the unsafe primitives",
    ).toEqual([]);
  });

  it("every other module under documents/ has at least one namer", () => {
    // A watched module with zero fan-in produces an empty result that matches an
    // empty expectation — the per-target version of the vacuity above.
    const modules = files.filter((f) => f.startsWith(DOCUMENTS) && f !== TESTING_SEAM);
    expect(modules.length, "control: documents/ is non-empty").toBeGreaterThan(2);
    for (const m of modules) {
      expect(
        edges.some((e) => e.to === m && e.from !== m),
        `${m} is imported by nothing — either it is dead, or the resolver stopped seeing its consumers`,
      ).toBe(true);
    }
  });

  it("no cycle is contained entirely within documents/", () => {
    // The one cycle property this boundary actually controls: ADR-034's sibling
    // modules must not tangle with each other. Tarjan rather than back-edge
    // detection, so the verdict cannot depend on readdir order — which differs
    // between Windows and CI's Linux runner.
    const nodes = files.filter((f) => f.startsWith(DOCUMENTS));
    const nodeSet = new Set(nodes);
    const adj = new Map<string, Set<string>>(nodes.map((n) => [n, new Set<string>()]));
    for (const e of edges) {
      if (e.from !== e.to && nodeSet.has(e.from) && nodeSet.has(e.to)) adj.get(e.from)?.add(e.to);
    }

    const index = new Map<string, number>();
    const low = new Map<string, number>();
    const stack: string[] = [];
    const onStack = new Set<string>();
    const sccs: string[][] = [];
    let counter = 0;

    const connect = (v: string) => {
      index.set(v, counter);
      low.set(v, counter);
      counter += 1;
      stack.push(v);
      onStack.add(v);
      for (const w of adj.get(v) ?? []) {
        if (!index.has(w)) {
          connect(w);
          low.set(v, Math.min(low.get(v) as number, low.get(w) as number));
        } else if (onStack.has(w)) {
          low.set(v, Math.min(low.get(v) as number, index.get(w) as number));
        }
      }
      if (low.get(v) === index.get(v)) {
        const scc: string[] = [];
        let w: string;
        do {
          w = stack.pop() as string;
          onStack.delete(w);
          scc.push(w);
        } while (w !== v);
        if (scc.length > 1) sccs.push(scc.sort());
      }
    };
    for (const n of nodes) if (!index.has(n)) connect(n);

    expect(nodes.length, "control: there are documents/ modules to check").toBeGreaterThan(2);
    expect(sccs, "these documents/ modules import each other in a loop").toEqual([]);
  });
});

describe("runtime export surfaces", () => {
  /**
   * The source sweeps above are keyed on module specifiers. This one is not,
   * and that is the point: it asks the loaded module what it actually exports.
   * Every way of widening THIS MODULE'S surface — a split `import` plus a bare
   * `export {}`, a wrapper function, a dynamic re-export, `export *`, an
   * aliased path — puts the new name back on this list.
   *
   * **Scope, stated because an earlier version of this comment overstated
   * it.** It said a two-hop launder through a new compat module was also
   * caught here. It is not: this spec reads the export surface of
   * `reload-family.ts` and nothing else, so a compat module that re-exports
   * from somewhere else is invisible to it. That case is the fan-in
   * inventory's, and the BARE re-export sub-case is neither's — it is pinned
   * in `tests/server/documents-open.test.ts`. A comment that claims a
   * neighbouring spec's coverage is worse than an unpinned guard, because it
   * makes the next reader stop looking.
   */
  it("documents/reload-family.ts exports exactly what is written down", {
    timeout: timeoutMs(45_000, 120_000),
  }, async () => {
    const mod = await import("../../src/server/documents/reload-family.js");
    expect(
      Object.keys(mod).sort(),
      "ADR-034 shrank this surface to three: Unit 7a moved the open entries out of what was then mcp/file-opener.ts, and 7c moved the remaining reload family here and deleted that module. A name reappearing here is the seam being undone, whatever syntax put it there. The fourth, restoreWelcomeDocument (#2605), is a new member of the family (it replaces an open document's content), not a returning one",
    ).toEqual(
      [
        "reloadDocumentFromMarkdown",
        "resolveExternalConflict",
        "restoreDocumentFromBackup",
        "restoreWelcomeDocument",
      ].sort(),
    );
  });

  it("documents/open.ts exports exactly what is written down", {
    timeout: timeoutMs(45_000, 120_000),
  }, async () => {
    const mod = await import("../../src/server/documents/open.js");
    expect(
      Object.keys(mod).sort(),
      "the seam's own surface — 7a added openFromRestore here, 7b added toWireResult",
    ).toEqual(
      [
        // `toWireResult` is the single projector from the internal `OpenSuccess`
        // union onto the flat JSON six sites put on the wire. It is exported
        // because those six live in three other modules — a second copy of the
        // projection is exactly what Unit 7b exists to prevent.
        // #2358 (ownership PR 1c): `tandem_open`'s wrapper must know which
        // document an open targets BEFORE the open runs, and must learn it
        // with the open path's own code — a copy that ran `realpathSync` ahead
        // of the unsafe-prefix screen would open the SMB connection the screen
        // exists to prevent. Both are pure of ownership; `openFromDisk` uses
        // them itself.
        // #2361: a scratchpad whose saved state is over the sync limit reopens
        // by the same clone a corrupt session's fallback uses.
        "cloneFallbackIntoDoc",
        "findOpenTarget",
        "kindOfOpenResult",
        "openFromDisk",
        "openFromRestore",
        "openFromUpload",
        "openScratchpad",
        // #2361: the same open under a known uuid, for the startup restore.
        "openScratchpadAs",
        "resolveOpenPath",
        "toWireResult",
      ].sort(),
    );
  });
});
