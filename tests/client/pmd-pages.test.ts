import { describe, expect, it } from "vitest";
import {
  type BlockTree,
  blockAt,
  blockMap,
  pagesNotices,
  pathPosition,
  readHits,
  readPages,
  stateVectorParam,
} from "../../src/client/utils/pmd-pages.js";

/** The Pages view's reading of `GET /api/pmd/pages` (pmd-render page-layout plan, PR 2). */

const key = `${"a".repeat(64)}:${"b".repeat(16)}`;
const base = {
  key,
  pages: 2,
  width: 612,
  height: 792,
  labels: ["1", "2"],
  problems: [],
  carriesFonts: true,
  replacedImages: 0,
  live: false,
  unmerged: false,
  hits: false,
  kinds: [],
  editOnPages: [],
  layoutMs: 40,
};

describe("readPages", () => {
  it("keeps only known engines in editOnPages (ADR-063 rule 7)", () => {
    const d = { ...base, editOnPages: ["msedge", "firefox", "toString", 3] };
    expect(readPages(d)?.editOnPages).toEqual(["msedge"]);
    expect(readPages({ ...base, editOnPages: "chromium" })?.editOnPages).toEqual([]);
    // A value that only stringifies to an engine name is not one, and each engine counts once.
    const odd = { ...base, editOnPages: [["msedge"], "webkit", "webkit"] };
    expect(readPages(odd)?.editOnPages).toEqual(["webkit"]);
  });

  it("keeps a well-formed answer", () => {
    expect(readPages(base)).toEqual(base);
  });

  it("refuses a bad key, a negative count, or pages with no size", () => {
    expect(readPages({ ...base, key: "x" })).toBeNull();
    expect(readPages({ ...base, pages: -1 })).toBeNull();
    expect(readPages({ ...base, width: 0 })).toBeNull();
    expect(readPages(null)).toBeNull();
  });

  it("keeps page ranges only with click targets, and only well formed", () => {
    const ranges = { starts: [[0], null], ends: [[1, 2], null] };
    const hits = { ...base, hits: true, kinds: ["heading"] };
    expect(readPages({ ...hits, ...ranges })?.ranges).toEqual(ranges);
    expect(readPages({ ...base, ...ranges })?.ranges).toBeUndefined();
    // One per page, each null or a non-empty path of indexes.
    expect(readPages({ ...hits, ...ranges, starts: [[0]] })?.ranges).toBeUndefined();
    expect(readPages({ ...hits, ...ranges, ends: [[], null] })?.ranges).toBeUndefined();
    expect(readPages({ ...hits, ...ranges, ends: [[-1], null] })?.ranges).toBeUndefined();
    expect(
      readPages({ ...hits, ...ranges, ends: [Array(33).fill(0), null] })?.ranges,
    ).toBeUndefined();
  });

  it("drops problems of the wrong shape", () => {
    const p = readPages({
      ...base,
      problems: [{ line: 3, code: "x", message: "m", warning: false }, { code: 1 }],
    });
    expect(p?.problems).toHaveLength(1);
  });
});

describe("pagesNotices", () => {
  it("says nothing for a clean layout", () => {
    expect(pagesNotices(base)).toEqual([]);
  });

  it("leaves why there are no pages to the problem's own words", () => {
    const problems = [{ line: 0, code: "no-font", message: "", warning: false }];
    expect(pagesNotices({ ...base, pages: 0, problems })).toEqual([]);
    expect(pagesNotices({ ...base, pages: 0 })).toEqual(["This file has no pages to show."]);
  });

  it("keeps a problem's path only when it is one", () => {
    const x = { line: 1, code: "a", message: "", warning: false };
    const read = (path: unknown) => readPages({ ...base, problems: [{ ...x, path }] })?.problems[0];
    expect(read([1, 0])).toEqual({ ...x, path: [1, 0] });
    expect(read([-1])).toEqual(x);
    expect(read("1")).toEqual(x);
  });

  it("counts replaced images and problems, but not warnings", () => {
    const n = pagesNotices({
      ...base,
      replacedImages: 2,
      problems: [
        { line: 1, code: "a", message: "", warning: false },
        { line: 2, code: "b", message: "", warning: true },
      ],
    });
    expect(n).toEqual([
      "2 images are shown as grey boxes: Tandem shows only PNG and JPEG images it has checked.",
      "The layout found one problem in this file, so some of it may not look as its author meant.",
    ]);
  });
});

describe("click targets", () => {
  const hits = {
    rows: [
      [20_000, 70_000, 200_000, 0],
      [40_000, 70_000, 150_000, 1],
      [40_000, 300_000, 400_000, 2],
      [60_000, 70_000, 90_000, -1],
    ] as [number, number, number, number][],
    paths: [[0], [1, 0], [2]],
  };

  it("reads a well-formed page and refuses a path index out of range", () => {
    expect(readHits(hits)).toEqual(hits);
    expect(readHits({ rows: [[1, 2, 3, 5]], paths: [[0]] })).toBeNull();
    expect(readHits({ rows: [], paths: [[-1]] })).toBeNull();
  });

  it("finds the nearest line, and on it the run whose words span the click", () => {
    expect(blockAt(hits, 100_000, 16_000)).toEqual([0]);
    expect(blockAt(hits, 100_000, 37_000)).toEqual([1, 0]);
    expect(blockAt(hits, 350_000, 37_000)).toEqual([2]);
    // A run with no block (a header) is never the answer.
    expect(blockAt(hits, 80_000, 58_000)).not.toBeNull();
    expect(blockAt({ rows: [[1, 1, 1, -1]], paths: [] }, 0, 0)).toBeNull();
  });

  /** A tree of blocks of the given sizes, shaped like a ProseMirror node. */
  type Node = BlockTree & { nodeSize: number; type: { name: string } };
  function tree(name: string, size: number, kids: Node[] = []): Node {
    return {
      type: { name },
      nodeSize: size,
      childCount: kids.length,
      child: (i: number) => kids[i],
    };
  }
  const doc: BlockTree = tree("doc", 0, [
    tree("heading", 7),
    tree("bulletList", 12, [tree("listItem", 5, [tree("paragraph", 3)]), tree("listItem", 5)]),
  ]);

  it("maps a path to the position just inside its block", () => {
    expect(pathPosition(doc, [0])).toBe(1);
    expect(pathPosition(doc, [1])).toBe(8);
    expect(pathPosition(doc, [1, 1])).toBe(14);
    expect(pathPosition(doc, [1, 0, 0])).toBe(10);
    // Past the editor's tree: as deep as it goes.
    expect(pathPosition(doc, [1, 9])).toBe(8);
  });

  it("trusts paths only while the editor's top-level blocks match", () => {
    expect(blockMap(doc, ["heading", "bulletList"])).toEqual([0, 1]);
    expect(blockMap(doc, ["?", "bulletList"])).toEqual([0, 1]);
    expect(blockMap(doc, ["paragraph", "bulletList"])).toBeNull();
    expect(blockMap(doc, ["heading"])).toBeNull();
  });

  it("matches past empty paragraphs the layout lacks (a save writes none)", () => {
    const withEmpty: BlockTree = tree("doc", 0, [
      tree("heading", 7),
      tree("paragraph", 2),
      tree("bulletList", 12, [tree("listItem", 5)]),
    ]);
    const map = blockMap(withEmpty, ["heading", "bulletList"]);
    expect(map).toEqual([0, 2]);
    // Block 1 of the layout is the list, after the empty paragraph.
    expect(pathPosition(withEmpty, [1], map ?? undefined)).toBe(10);
    // A paragraph with text is never left out.
    const withText: BlockTree = tree("doc", 0, [
      tree("heading", 7),
      tree("paragraph", 4, [tree("text", 2)]),
      tree("bulletList", 12),
    ]);
    expect(blockMap(withText, ["heading", "bulletList"])).toBeNull();
  });

  it("sends the state vector as base64url", () => {
    expect(stateVectorParam(new Uint8Array([251, 255, 0]))).toBe("-_8A");
  });
});
