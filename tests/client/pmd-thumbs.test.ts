import { describe, expect, it } from "vitest";
import type { BlockTree, PmdPages } from "../../src/client/utils/pmd-pages.js";
import { caretFor, firstHeadings, pageAt, pageSpans } from "../../src/client/utils/pmd-thumbs.js";

/** The left rail's Pages tab: where pages sit in the text (pmd-render pages-tab plan, items 6-7). */

type Node = BlockTree & { nodeSize: number; type: { name: string } };

/** Top-level blocks of the given sizes, each a leaf. */
function doc(kinds: string[], size = 10): BlockTree {
  const leaf = (name: string): Node => ({
    childCount: 0,
    child: () => {
      throw new Error("leaf");
    },
    nodeSize: size,
    type: { name },
  });
  const kids = kinds.map(leaf);
  return { childCount: kids.length, child: (i) => kids[i] };
}

const pages = (over: Partial<PmdPages>): PmdPages => ({
  key: "k",
  pages: 3,
  width: 1,
  height: 1,
  labels: ["1", "2", "3"],
  problems: [],
  replacedImages: 0,
  live: true,
  unmerged: false,
  hits: true,
  kinds: ["heading", "paragraph", "paragraph"],
  ranges: { starts: [[0], [1], null], ends: [[1], [2], null] },
  ...over,
});

describe("pageSpans", () => {
  it("maps each page's blocks into the editor", () => {
    // Blocks of size 10: block k's inside is at 10k + 1.
    expect(pageSpans(doc(["heading", "paragraph", "paragraph"]), pages({}))).toEqual({
      starts: [1, 11, null],
      ends: [11, 21, null],
    });
  });

  it("gives no map without click targets, ranges, or a matching editor", () => {
    const d = doc(["heading", "paragraph", "paragraph"]);
    expect(pageSpans(d, pages({ hits: false }))).toBeNull();
    expect(pageSpans(d, pages({ ranges: undefined }))).toBeNull();
    expect(pageSpans(doc(["paragraph"]), pages({}))).toBeNull();
  });
});

describe("pageAt", () => {
  const spans = { starts: [1, 11, null, 31], ends: [11, 21, null, 41] };

  it("finds the page whose last block is at or after the position", () => {
    expect(pageAt(spans, 1)).toBe(0);
    expect(pageAt(spans, 11)).toBe(0);
    expect(pageAt(spans, 15)).toBe(1);
    // Skips a page with no block of its own.
    expect(pageAt(spans, 25)).toBe(3);
    expect(pageAt(spans, 999)).toBe(3);
  });
});

describe("caretFor", () => {
  it("is the page's first block, or an earlier page's when it starts none", () => {
    const spans = { starts: [1, null, 21], ends: [11, 11, 21] };
    expect(caretFor(spans, 0)).toBe(1);
    expect(caretFor(spans, 1)).toBe(1);
    expect(caretFor(spans, 2)).toBe(21);
    expect(caretFor({ starts: [null], ends: [null] }, 0)).toBeNull();
  });
});

describe("firstHeadings", () => {
  it("names each page's first heading, and none on a page without one", () => {
    const spans = { starts: [1, 11, 31], ends: [11, 21, 41] };
    const heads = [
      { pos: 0, text: "Intro" },
      { pos: 30, text: "Later" },
      { pos: 40, text: "Last" },
    ];
    expect(firstHeadings(spans, heads)).toEqual(["Intro", "", "Later"]);
  });
});
