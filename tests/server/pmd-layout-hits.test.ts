import { describe, expect, it } from "vitest";
import { MAX_DEPTH } from "../../src/server/file-io/pmd/block-parse.js";
import {
  bodyPaths,
  MAX_ROWS_PER_PAGE,
  pageHits,
  pathAt,
  readRows,
} from "../../src/server/file-io/pmd/layout-hits.js";

/** Where a click on a laid-out page lands (pmd-render page-layout plan, PR 3). */

const record = [
  "version 0.1",
  "page 595276 841890 1",
  "block 1",
  "text 90626 70866 Title 103106 here",
  "block 3",
  "text 118834 70866 One 119046 two",
  "text 130000 70866 three",
  "page 595276 841890 2",
  "block 0",
  "text 50000 70866 header",
  "block 5",
  "text 60000 70866 Item",
].join("\n");

describe("readRows", () => {
  it("keeps each run's baseline, first and last word x, and block line", () => {
    expect(readRows(record)).toEqual([
      [
        [90626, 70866, 103106, 1],
        [118834, 70866, 119046, 3],
        [130000, 70866, 70866, 3],
      ],
      [[60000, 70866, 70866, 5]],
    ]);
  });

  it("stops at a malformed number and keeps what came before", () => {
    expect(readRows("page 1 1 1\nblock 1\ntext 5 6 a\nblock x\ntext 7 8 b")).toEqual([
      [[5, 6, 6, 1]],
    ]);
  });

  it("caps the rows of one page", () => {
    const many = Array.from({ length: MAX_ROWS_PER_PAGE + 5 }, (_, i) => `text ${i} 0 w`);
    expect(readRows(["page 1 1 1", "block 1", ...many].join("\n"))[0]).toHaveLength(
      MAX_ROWS_PER_PAGE,
    );
  });
});

describe("bodyPaths", () => {
  const body = ["# Title", "", "Para", "", "- one", "- two", "  ", "  inner", "", "> quote"].join(
    "\n",
  );

  it("maps each block's start line to its place in the editor", () => {
    const paths = bodyPaths(body);
    expect(paths.kinds).toEqual(["heading", "paragraph", "bulletList", "blockquote"]);
    expect(paths.paths[pathAt(paths, 1)]).toEqual([0]);
    expect(paths.paths[pathAt(paths, 3)]).toEqual([1]);
    expect(paths.paths[pathAt(paths, 5)]).toEqual([2, 0, 0]);
    expect(paths.paths[pathAt(paths, 6)]).toEqual([2, 1, 0]);
    expect(paths.paths[pathAt(paths, 8)]).toEqual([2, 1, 1]);
    expect(paths.paths[pathAt(paths, 10)]).toEqual([3, 0]);
  });

  it("describes no container at the depth cap, which is one leaf (PR 3027 review 10, finding 6)", () => {
    // A quote, then lists nested in it: a list sits at every even path length.
    const lines = Array.from({ length: 20 }, (_, k) => `> ${"  ".repeat(k)}- level ${k}`);
    const { inner } = bodyPaths(lines.join("\n"));
    const depths = inner.map(([key]) => key.split(".").length);
    expect(Math.max(...depths)).toBe(MAX_DEPTH - 1);
  });

  it("joins rows to paths, and a line before every block to none", () => {
    const paths = bodyPaths("\n\nPara");
    expect(pathAt(paths, 1)).toBe(-1);
    expect(pageHits("page 1 1 1\nblock 3\ntext 5 6 a", paths)[0][0][3]).toBe(pathAt(paths, 3));
  });
});
