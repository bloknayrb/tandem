/**
 * The parse worker (`src/server/file-io/md-parse-worker.ts`) is its own bundle
 * so that it runs the parsers and nothing else: no server module with an
 * import-time side effect, no log sink, no store. This pins every `src` module
 * it can reach through value imports (type-only imports are erased), so a new
 * one fails here and must be added on purpose, after checking it has no
 * import-time side effect.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ENTRY = "src/server/file-io/md-parse-worker.ts";

const REACHABLE = [
  "src/server/file-io/block-join.ts",
  "src/server/file-io/bracket-names.ts",
  "src/server/file-io/code-block.ts",
  "src/server/file-io/escape-noise.ts",
  "src/server/file-io/hardbreak-normalize.ts",
  "src/server/file-io/line-endings.ts",
  "src/server/file-io/line-starts.ts",
  "src/server/file-io/markdown.ts",
  "src/server/file-io/math-save.ts",
  "src/server/file-io/md-math.ts",
  "src/server/file-io/md-parse-worker.ts",
  "src/server/file-io/md-parser.ts",
  "src/server/file-io/md-tree.ts",
  "src/server/file-io/mdast-ydoc.ts",
  "src/server/file-io/phrasing-tidy.ts",
  "src/server/file-io/pmd/anchor.ts",
  "src/server/file-io/pmd/assets.ts",
  "src/server/file-io/pmd/backup.ts",
  "src/server/file-io/pmd/block-like-runs.ts",
  "src/server/file-io/pmd/block-parse.ts",
  "src/server/file-io/pmd/blocks.ts",
  "src/server/file-io/pmd/canon.ts",
  "src/server/file-io/pmd/comment-list.ts",
  "src/server/file-io/pmd/comments-out.ts",
  "src/server/file-io/pmd/comments.ts",
  "src/server/file-io/pmd/compare.ts",
  "src/server/file-io/pmd/container.ts",
  "src/server/file-io/pmd/disk-runs.ts",
  "src/server/file-io/pmd/file.ts",
  "src/server/file-io/pmd/form-answers.ts",
  "src/server/file-io/pmd/gate.ts",
  "src/server/file-io/pmd/hidden-text.ts",
  "src/server/file-io/pmd/leading-label.ts",
  "src/server/file-io/pmd/locate.ts",
  "src/server/file-io/pmd/normalize.ts",
  "src/server/file-io/pmd/pair.ts",
  "src/server/file-io/pmd/push-all.ts",
  "src/server/file-io/pmd/save-error.ts",
  "src/server/file-io/pmd/save-markers.ts",
  "src/server/file-io/pmd/save.ts",
  "src/server/file-io/pmd/signature.ts",
  "src/server/file-io/pmd/stale-at.ts",
  "src/server/file-io/pmd/stray-closers.ts",
  "src/server/file-io/pmd/table.ts",
  "src/server/file-io/pmd/trim-lines.ts",
  "src/server/file-io/pmd/view-data.ts",
  "src/server/file-io/pmd/write-definitions.ts",
  "src/server/file-io/pmd/write-items.ts",
  "src/server/file-io/pmd/write-marks.ts",
  "src/server/file-io/pmd/write-tables.ts",
  "src/server/file-io/pmd/write.ts",
  "src/server/file-io/table-separator.ts",
  "src/server/mcp/document-model.ts",
  "src/server/mcp/populate-lines.ts",
  "src/shared/constants.ts",
  "src/shared/frontmatter.ts",
  "src/shared/image-src-safety.ts",
  "src/shared/math/scan.ts",
  "src/shared/offsets.ts",
  "src/shared/origins.ts",
  "src/shared/pmd/attrs.ts",
  "src/shared/pmd/block-starts.ts",
  "src/shared/pmd/columns.ts",
  "src/shared/pmd/entities.ts",
  "src/shared/pmd/escape.ts",
  "src/shared/pmd/hidden.ts",
  "src/shared/pmd/html.ts",
  "src/shared/pmd/image-size.ts",
  "src/shared/pmd/inline-spans.ts",
  "src/shared/pmd/inlines.ts",
  "src/shared/pmd/refs.ts",
  "src/shared/pmd/space.ts",
  "src/shared/pmd/table.ts",
  "src/shared/pmd/view-data.ts",
  "src/shared/pmd/view.ts",
  "src/shared/positions/types.ts",
  "src/shared/positions/ydoc.ts",
];

/** Relative value imports and re-exports; `import type` / `export type` are skipped. */
const IMPORT =
  /^\s*(?:import|export)\s+(?!type\b)[^;]*?\bfrom\s+"(\.[^"]+)"|^\s*import\s+"(\.[^"]+)"/gms;

function resolve(from: string, spec: string): string {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));
  for (const c of [base.replace(/\.js$/, ".ts"), `${base}.ts`, `${base}/index.ts`]) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error(`${from} imports ${spec}, which resolves to no file`);
}

function reachable(entry: string): string[] {
  const seen = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    const source = fs.readFileSync(file, "utf-8");
    for (const m of source.matchAll(IMPORT)) queue.push(resolve(file, m[1] ?? m[2]));
  }
  return [...seen].sort();
}

/**
 * The `.pmd` pages worker (`pmd-pages-worker.ts`) is held to the same rule. It
 * runs the save merge for live pages, so it reaches the save library; apart
 * from its own engine, hit, PDF-check and new-file modules it reaches nothing the parse
 * worker does not.
 */
const PAGES_ENTRY = "src/server/file-io/pmd-pages-worker.ts";
const PAGES_REACHABLE = [
  "src/server/file-io/block-join.ts",
  "src/server/file-io/bracket-names.ts",
  "src/server/file-io/code-block.ts",
  "src/server/file-io/escape-noise.ts",
  "src/server/file-io/hardbreak-normalize.ts",
  "src/server/file-io/line-endings.ts",
  "src/server/file-io/line-starts.ts",
  "src/server/file-io/markdown.ts",
  "src/server/file-io/math-save.ts",
  "src/server/file-io/md-math.ts",
  "src/server/file-io/md-parser.ts",
  "src/server/file-io/md-tree.ts",
  "src/server/file-io/mdast-ydoc.ts",
  "src/server/file-io/phrasing-tidy.ts",
  "src/server/file-io/pmd-pages-worker.ts",
  "src/server/file-io/pmd/anchor.ts",
  "src/server/file-io/pmd/assets.ts",
  "src/server/file-io/pmd/backup.ts",
  "src/server/file-io/pmd/block-like-runs.ts",
  "src/server/file-io/pmd/block-parse.ts",
  "src/server/file-io/pmd/block-runs.ts",
  "src/server/file-io/pmd/blocks.ts",
  "src/server/file-io/pmd/canon.ts",
  "src/server/file-io/pmd/comments.ts",
  "src/server/file-io/pmd/container.ts",
  "src/server/file-io/pmd/disk-runs.ts",
  "src/server/file-io/pmd/drawn-extents.ts",
  "src/server/file-io/pmd/file.ts",
  "src/server/file-io/pmd/font-assets.ts",
  "src/server/file-io/pmd/fonts/cmap.ts",
  "src/server/file-io/pmd/fonts/glyf.ts",
  "src/server/file-io/pmd/fonts/hb-subset.ts",
  "src/server/file-io/pmd/fonts/kern.ts",
  "src/server/file-io/pmd/fonts/layout-common.ts",
  "src/server/file-io/pmd/fonts/layout-context.ts",
  "src/server/file-io/pmd/fonts/layout-gdef.ts",
  "src/server/file-io/pmd/fonts/layout-gpos.ts",
  "src/server/file-io/pmd/fonts/layout-gsub.ts",
  "src/server/file-io/pmd/fonts/layout.ts",
  "src/server/file-io/pmd/fonts/rebuild.ts",
  "src/server/file-io/pmd/fonts/sfnt.ts",
  "src/server/file-io/pmd/fonts/tables.ts",
  "src/server/file-io/pmd/form-answers.ts",
  "src/server/file-io/pmd/gate.ts",
  "src/server/file-io/pmd/layout-engine.ts",
  "src/server/file-io/pmd/layout-hits.ts",
  "src/server/file-io/pmd/leading-label.ts",
  "src/server/file-io/pmd/locate.ts",
  "src/server/file-io/pmd/new-file/characters.ts",
  "src/server/file-io/pmd/new-file/convert.ts",
  "src/server/file-io/pmd/new-file/front-matter.ts",
  "src/server/file-io/pmd/new-file/headings.ts",
  "src/server/file-io/pmd/new-file/html.ts",
  "src/server/file-io/pmd/new-file/job.ts",
  "src/server/file-io/pmd/new-file/marks.ts",
  "src/server/file-io/pmd/new-file/report.ts",
  "src/server/file-io/pmd/new-file/starter.ts",
  "src/server/file-io/pmd/new-file/write.ts",
  "src/server/file-io/pmd/normalize.ts",
  "src/server/file-io/pmd/page-strip.ts",
  "src/server/file-io/pmd/pair.ts",
  "src/server/file-io/pmd/pdf-check.ts",
  "src/server/file-io/pmd/pdf-read.ts",
  "src/server/file-io/pmd/push-all.ts",
  "src/server/file-io/pmd/record-layout.ts",
  "src/server/file-io/pmd/record-runs.ts",
  "src/server/file-io/pmd/save-error.ts",
  "src/server/file-io/pmd/save-markers.ts",
  "src/server/file-io/pmd/save.ts",
  "src/server/file-io/pmd/signature.ts",
  "src/server/file-io/pmd/slow-layout.ts",
  "src/server/file-io/pmd/source-check.ts",
  "src/server/file-io/pmd/stale-at.ts",
  "src/server/file-io/pmd/stray-closers.ts",
  "src/server/file-io/pmd/table.ts",
  "src/server/file-io/pmd/trim-lines.ts",
  "src/server/file-io/pmd/view-data.ts",
  "src/server/file-io/pmd/write-definitions.ts",
  "src/server/file-io/pmd/write-items.ts",
  "src/server/file-io/pmd/write-marks.ts",
  "src/server/file-io/pmd/write-tables.ts",
  "src/server/file-io/pmd/write.ts",
  "src/server/file-io/table-separator.ts",
  "src/server/mcp/document-model.ts",
  "src/server/mcp/populate-lines.ts",
  "src/shared/constants.ts",
  "src/shared/frontmatter.ts",
  "src/shared/image-src-safety.ts",
  "src/shared/math/scan.ts",
  "src/shared/offsets.ts",
  "src/shared/origins.ts",
  "src/shared/pmd/attrs.ts",
  "src/shared/pmd/block-digest.ts",
  "src/shared/pmd/block-map.ts",
  "src/shared/pmd/block-starts.ts",
  "src/shared/pmd/columns.ts",
  "src/shared/pmd/containers.ts",
  "src/shared/pmd/entities.ts",
  "src/shared/pmd/escape.ts",
  "src/shared/pmd/hidden.ts",
  "src/shared/pmd/html.ts",
  "src/shared/pmd/image-size.ts",
  "src/shared/pmd/inline-spans.ts",
  "src/shared/pmd/inlines.ts",
  "src/shared/pmd/leaf-walk.ts",
  "src/shared/pmd/refs.ts",
  "src/shared/pmd/space.ts",
  "src/shared/pmd/table.ts",
  "src/shared/pmd/view-data.ts",
  "src/shared/pmd/view.ts",
  "src/shared/positions/types.ts",
  "src/shared/positions/ydoc.ts",
];

describe("pages worker import graph", () => {
  it("reaches only the pinned modules", () => {
    expect(reachable(PAGES_ENTRY)).toEqual(PAGES_REACHABLE);
  });

  it("reaches nothing the parse worker does not, but its own modules", () => {
    const parse = new Set(reachable(ENTRY));
    expect(reachable(PAGES_ENTRY).filter((f) => !parse.has(f))).toEqual([
      "src/server/file-io/pmd-pages-worker.ts",
      "src/server/file-io/pmd/block-runs.ts",
      "src/server/file-io/pmd/drawn-extents.ts",
      "src/server/file-io/pmd/font-assets.ts",
      "src/server/file-io/pmd/fonts/cmap.ts",
      "src/server/file-io/pmd/fonts/glyf.ts",
      "src/server/file-io/pmd/fonts/hb-subset.ts",
      "src/server/file-io/pmd/fonts/kern.ts",
      "src/server/file-io/pmd/fonts/layout-common.ts",
      "src/server/file-io/pmd/fonts/layout-context.ts",
      "src/server/file-io/pmd/fonts/layout-gdef.ts",
      "src/server/file-io/pmd/fonts/layout-gpos.ts",
      "src/server/file-io/pmd/fonts/layout-gsub.ts",
      "src/server/file-io/pmd/fonts/layout.ts",
      "src/server/file-io/pmd/fonts/rebuild.ts",
      "src/server/file-io/pmd/fonts/sfnt.ts",
      "src/server/file-io/pmd/fonts/tables.ts",
      "src/server/file-io/pmd/layout-engine.ts",
      "src/server/file-io/pmd/layout-hits.ts",
      "src/server/file-io/pmd/new-file/characters.ts",
      "src/server/file-io/pmd/new-file/convert.ts",
      "src/server/file-io/pmd/new-file/front-matter.ts",
      "src/server/file-io/pmd/new-file/headings.ts",
      "src/server/file-io/pmd/new-file/html.ts",
      "src/server/file-io/pmd/new-file/job.ts",
      "src/server/file-io/pmd/new-file/marks.ts",
      "src/server/file-io/pmd/new-file/report.ts",
      "src/server/file-io/pmd/new-file/starter.ts",
      "src/server/file-io/pmd/new-file/write.ts",
      "src/server/file-io/pmd/page-strip.ts",
      "src/server/file-io/pmd/pdf-check.ts",
      "src/server/file-io/pmd/pdf-read.ts",
      "src/server/file-io/pmd/record-layout.ts",
      "src/server/file-io/pmd/record-runs.ts",
      "src/server/file-io/pmd/slow-layout.ts",
      "src/server/file-io/pmd/source-check.ts",
      "src/shared/pmd/block-digest.ts",
      "src/shared/pmd/block-map.ts",
      "src/shared/pmd/containers.ts",
      "src/shared/pmd/leaf-walk.ts",
    ]);
  });
});

describe("parse worker import graph", () => {
  it("reaches only the pinned modules", () => {
    expect(reachable(ENTRY)).toEqual(REACHABLE);
  });

  it("would notice a new import (the walk follows re-exports and side-effect imports)", () => {
    const src = 'import "./a.js";\nexport { x } from "./b.js";\nimport type { T } from "./c.js";\n';
    expect([...src.matchAll(IMPORT)].map((m) => m[1] ?? m[2])).toEqual(["./a.js", "./b.js"]);
  });
});
