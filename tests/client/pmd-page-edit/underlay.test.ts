import { describe, expect, it } from "vitest";
import { removedExactly } from "../../../src/client/editor/pmd-page-edit/page-images";
import { strippedLists } from "../../../src/client/editor/pmd-page-edit/underlay";

const lines = (...pages: number[]) => ({ lines: pages.map((page) => ({ page })) });

describe("underlay", () => {
  it("lists each page's paired blocks in ascending order, once each", () => {
    const lists = strippedLists(
      [
        { ordinal: 4, model: lines(1, 1, 2) },
        { ordinal: 2, model: lines(1) },
      ],
      3,
    );
    expect(lists).toEqual([[], [2, 4], [4]]);
    expect(() => strippedLists([{ ordinal: 0, model: lines(3) }], 3)).toThrow();
  });

  it("accepts a stripped page only when exactly the asked blocks were removed", () => {
    expect(removedExactly([1, 2], [1, 2])).toBe(true);
    expect(removedExactly([1], [1, 2])).toBe(false);
    expect(removedExactly(null, [1])).toBe(false);
    expect(removedExactly([1, 3], [1, 2])).toBe(false);
  });
});
