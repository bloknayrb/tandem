import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { PmdLayout, prepareForLayout } from "../../src/server/file-io/pmd/layout-engine.js";
import { bodyPaths, comparePaths, pageRanges } from "../../src/server/file-io/pmd/layout-hits.js";

/**
 * Each laid-out page's first and last block, for the left rail's Pages tab
 * (pmd-render pages-tab plan, item 5). The first version of the plan read a
 * page's first TEXT row, which put a block that runs across pages on its last
 * page; these pin the `block`/`marker` reading against the real engine.
 */

const root = path.resolve(import.meta.dirname, "../..");
let module: WebAssembly.Module;
beforeAll(async () => {
  module = await WebAssembly.compile(readFileSync(path.join(root, "vendor/pmd-web/pmd.wasm")));
});

/** report.pmd's fonts and style around a generated body. */
function withBody(body: string): string {
  const report = readFileSync(path.join(root, "tests/fixtures/pmd/report.pmd"), "utf8");
  const a = report.indexOf("%PMD:body\n") + "%PMD:body\n".length;
  const text = report.slice(0, a) + body + report.slice(report.indexOf("%PMD:style\n"));
  // The fixture's comments anchor to its own body's lines.
  return `${text.slice(0, text.indexOf("%PMD:comments\n"))}%PMD:end\n`;
}

function laidOut(body: string) {
  const prepared = prepareForLayout(withBody(body));
  if (!prepared.ok) throw new Error("not a .pmd");
  const layout = new PmdLayout(module, prepared.text);
  return { record: layout.record(), pages: layout.info.pages };
}

describe("pageRanges on the real engine", () => {
  // A paragraph over two pages, a long list, a long table (its header
  // repeated), a long code block, then an image alone on the last page.
  const body = [
    "# Long file",
    "",
    Array.from({ length: 900 }, (_, i) => `word${i}`).join(" "),
    "",
    ...Array.from({ length: 50 }, (_, i) => `- item ${i}`),
    "",
    "| A | B |",
    "|---|---|",
    ...Array.from({ length: 70 }, (_, i) => `| r${i} | ${i} |`),
    "",
    "```",
    ...Array.from({ length: 80 }, (_, i) => `line ${i}`),
    "```",
    "",
    ":: page-break",
    "",
    "![Company logo](asset:logo)",
    "",
  ].join("\n");

  it("names each page's first and last block, in document order", () => {
    const { record, pages } = laidOut(body);
    const ranges = pageRanges(record, bodyPaths(body), pages);
    expect(ranges).not.toBeNull();
    if (!ranges) return;
    expect(ranges.starts).toHaveLength(pages);
    for (let n = 0; n < pages; n++) {
      const [s, e] = [ranges.starts[n], ranges.ends[n]];
      expect(s && e, `page ${n}`).toBeTruthy();
      if (s && e) expect(comparePaths(s, e)).toBeLessThanOrEqual(0);
      if (n > 0 && s) expect(comparePaths(ranges.ends[n - 1] ?? [], s)).toBeLessThanOrEqual(0);
    }
    // Page 1 holds the heading and the paragraph's start; page 2 continues it.
    expect(ranges.starts[0]).toEqual([0]);
    expect(ranges.starts[1]).toEqual([1]);
    // A page inside the list starts at an item, not at the list itself.
    expect(ranges.starts.some((s) => s?.length === 3 && s[0] === 2 && s[1] > 0)).toBe(true);
    // The image page names the image's block (it has no text row).
    expect(ranges.starts[pages - 1]).toEqual(ranges.ends[pages - 1]);
    expect(ranges.starts[pages - 1]?.[0]).toBe(6);
  });
});

describe("pageRanges on hand-written records", () => {
  const body = "# T\n\nPara one\n\nPara two\n\nPara three";
  const paths = bodyPaths(body);

  it("skips the running heads' block 0 and pads pages with no block", () => {
    const record = ["page 1 1 1", "block 0", "block 1", "block 3", "page 1 1 2", "block 0"].join(
      "\n",
    );
    expect(pageRanges(record, paths, 3)).toEqual({
      starts: [[0], null, null],
      ends: [[1], null, null],
    });
  });

  it("answers no map for a malformed number, too many pages, or blocks out of order", () => {
    expect(pageRanges("page 1 1 1\nblock x", paths, 1)).toBeNull();
    expect(pageRanges("page 1 1 1\npage 1 1 2", paths, 1)).toBeNull();
    expect(pageRanges("page 1 1 1\nblock 5\npage 1 1 2\nblock 3", paths, 2)).toBeNull();
  });
});
