import { describe, expect, it } from "vitest";
import { nearBlock } from "../../../src/client/editor/pmd-page-edit/collapsed-click";
import { COLLAPSED_NOTE, editEndNote } from "../../../src/client/editor/pmd-page-edit/why-note";
import type { PmdPageHits } from "../../../src/client/utils/pmd-pages";

// Two rows: a list's line at baseline 100 pt, a paragraph's at 140 pt.
const hits: PmdPageHits = {
  rows: [
    [100_000, 72_000, 300_000, 0],
    [140_000, 72_000, 400_000, 1],
  ],
  paths: [[3], [4]],
};

describe("nearBlock", () => {
  it("names the block drawn under a click near its line", () => {
    expect(nearBlock(hits, 100_000, 96_000)).toEqual([3]);
    expect(nearBlock(hits, 100_000, 136_000)).toEqual([4]);
  });

  it("names no block for a click far from every line (a margin, a picture)", () => {
    expect(nearBlock(hits, 100_000, 300_000)).toBeNull();
    expect(nearBlock(hits, 100_000, 40_000)).toBeNull();
  });

  it("names no block for a click level with a line but far beside it (a wide margin, another column)", () => {
    expect(nearBlock(hits, 20_000, 96_000)).toBeNull();
    expect(nearBlock(hits, 470_000, 136_000)).toBeNull();
    // Within half an inch of the words it still counts.
    expect(nearBlock(hits, 40_000, 96_000)).toEqual([3]);
    expect(nearBlock(hits, 430_000, 136_000)).toEqual([4]);
    // The row's right end is its last word's start: a click over that word,
    // as far as blockAt reaches past it, is near (PR 3027 review 4, finding 2).
    expect(nearBlock(hits, 455_000, 136_000)).toEqual([4]);
  });

  it("measures beside a block against all its rows, as an empty table cell needs (PR 3027 review 5, finding 3)", () => {
    // A table's two rows: the first has words in both cells, the second only in the left.
    const table: PmdPageHits = {
      rows: [
        [100_000, 72_000, 400_000, 0],
        [120_000, 72_000, 110_000, 0],
      ],
      paths: [[5]],
    };
    expect(nearBlock(table, 380_000, 116_000)).toEqual([5]);
  });

  it("does not reach across the gutter for a block that runs on into the next column (PR 3027 review 7, finding 3)", () => {
    // Column 1's last two lines, then column 2's first two, of one block.
    const flow: PmdPageHits = {
      rows: [
        [700_000, 72_000, 250_000, 0],
        [720_000, 72_000, 250_000, 0],
        [80_000, 330_000, 520_000, 0],
        [100_000, 330_000, 520_000, 0],
      ],
      paths: [[6]],
    };
    expect(nearBlock(flow, 320_000, 716_000)).toBeNull();
    expect(nearBlock(flow, 200_000, 716_000)).toEqual([6]);
    expect(nearBlock(flow, 500_000, 96_000)).toEqual([6]);
  });

  it("is not stretched over the gutter by a full-width title further up the page (PR 3027 review 17, finding 2)", () => {
    const page: PmdPageHits = {
      rows: [
        [60_000, 72_000, 500_000, 1], // the title, across both columns
        [300_000, 72_000, 90_000, 0], // the code block's short line, column 1
        [300_000, 330_000, 520_000, 2], // column 2's line level with it
      ],
      paths: [[3], [1], [7]],
    };
    // In the gutter, level with the code: nothing.
    expect(nearBlock(page, 250_000, 296_000)).toBeNull();
  });

  it("skips rows that name no block", () => {
    const none: PmdPageHits = { rows: [[100_000, 0, 100_000, -1]], paths: [] };
    expect(nearBlock(none, 50_000, 96_000)).toBeNull();
  });
});

describe("the collapsed end", () => {
  it("says the part can't be edited on the page yet, not that something failed", () => {
    expect(editEndNote({ kind: "collapsed", pos: 5 })).toBe(COLLAPSED_NOTE);
  });
});
