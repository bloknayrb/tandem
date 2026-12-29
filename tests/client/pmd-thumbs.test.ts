import { Schema } from "@tiptap/pm/model";
import { describe, expect, it } from "vitest";
import type { BlockTree, PmdPages } from "../../src/client/utils/pmd-pages.js";
import {
  blockPage,
  caretFor,
  firstHeadings,
  followBlock,
  pageAt,
  pageSpans,
} from "../../src/client/utils/pmd-thumbs.js";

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
  carriesFonts: true,
  replacedImages: 0,
  live: true,
  unmerged: false,
  hits: true,
  kinds: ["heading", "paragraph", "paragraph"],
  ranges: { starts: [[0], [1], null], ends: [[1], [2], null] },
  editOnPages: [],
  layoutMs: 40,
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

  it("is the last page that starts at or before the position", () => {
    expect(pageAt(spans, 1)).toBe(0);
    // At the start of a block that runs on from page 0: page 0.
    expect(pageAt(spans, 11)).toBe(0);
    expect(pageAt(spans, 15)).toBe(1);
    // Skips a page with no block of its own.
    expect(pageAt(spans, 25)).toBe(1);
    expect(pageAt(spans, 31)).toBe(3);
    expect(pageAt(spans, 999)).toBe(3);
  });

  it("keeps the page while the top is in its last block, which ends there", () => {
    // Page 0's last block (at 21) fits on it; page 1 starts a new block at 31.
    const whole = { starts: [1, 31], ends: [21, 41] };
    expect(pageAt(whole, 25)).toBe(0);
    expect(pageAt(whole, 31)).toBe(1);
  });

  it("names the first of several pages one long block fills", () => {
    const long = { starts: [1, 11, 11, 11, 51], ends: [11, 11, 11, 41, 61] };
    expect(pageAt(long, 30)).toBe(1);
    expect(pageAt(long, 55)).toBe(4);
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

const schema = new Schema({
  nodes: {
    doc: { content: "paragraph*" },
    paragraph: { content: "text*" },
    text: {},
  },
});
/** A document of these paragraphs, built anew as another tab's edit builds it. */
const paras = (...texts: string[]) =>
  schema.node(
    "doc",
    null,
    texts.map((t) => schema.node("paragraph", null, t ? [schema.text(t)] : [])),
  );

describe("followBlock", () => {
  /** Just inside the paragraph starting with `text`, as a page's start is. */
  const inside = (doc: ReturnType<typeof paras>, text: string) => {
    let found = -1;
    doc.descendants((node, pos) => {
      if (node.type.name === "paragraph" && node.textContent.startsWith(text)) found = pos + 1;
    });
    return found;
  };
  const before = paras("First", "Second", "Third");
  const at = inside(before, "Second");

  it.each([
    ["text typed at its start", ["First", "Typed Second", "Third"], "Typed"],
    ["text typed further on", ["First", "Second typed", "Third"], "Second"],
    ["Enter at its start", ["First", "", "Second", "Third"], "Second"],
    ["Enter inside it", ["First", "Sec", "ond", "Third"], "Sec"],
    ["words added before it", ["First, longer", "Second", "Third"], "Second"],
    ["a paragraph added before it", ["New", "First", "Second", "Third"], "Second"],
    ["a paragraph removed before it", ["Second", "Third"], "Second"],
    ["an edit after it", ["First", "Second", "Third, longer"], "Second"],
  ])("follows its block past %s", (_name, texts, block) => {
    const after = paras(...texts);
    expect(followBlock(before, after, at)).toBe(inside(after, block));
  });

  it("stays inside the document when the block is deleted", () => {
    expect(followBlock(before, paras("First"), at)).toBeLessThanOrEqual(
      paras("First").content.size,
    );
    expect(followBlock(before, paras(), at)).toBe(0);
  });
});

describe("blockPage", () => {
  const text = "x".repeat(8);
  const doc = paras(text, text, text); // Blocks start at 1, 11 and 21.

  it("is the page the block begins on, wherever in the block the position is", () => {
    const spans = { starts: [1, 11, 21], ends: [1, 11, 21] };
    expect([1, 8, 11, 15, 21, 29].map((pos) => blockPage(spans, doc, pos))).toEqual([
      0, 0, 1, 1, 2, 2,
    ]);
    // The second block runs on to the third page: still where it begins.
    expect(blockPage({ starts: [1, 11, 11], ends: [1, 11, 21] }, doc, 15)).toBe(1);
  });

  it("moves back when the page break before the block goes", () => {
    expect(blockPage({ starts: [1, 21], ends: [11, 21] }, doc, 21)).toBe(1);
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
