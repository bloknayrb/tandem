import { describe, expect, it } from "vitest";
import { alongLane, apart, found, numbered } from "../../src/client/shell/console-scale";

describe("places on the Console scale", () => {
  it("puts the document's top, middle, and end on the lane's", () => {
    expect([0, 1000, 2000].map((y) => alongLane(y, 2000, 600))).toEqual([0, 300, 600]);
  });

  it("stays on the lane for what lies past either end, and in an empty document", () => {
    expect([-50, 2600].map((y) => alongLane(y, 2000, 600))).toEqual([0, 600]);
    expect(alongLane(40, 0, 600)).toBe(0);
  });

  it("leaves out a mark that would touch the one above it", () => {
    const marks = [30, 10, 12, 33].map((at) => ({ at }));
    expect(apart(marks, 4).map((m) => m.at)).toEqual([10, 30]);
  });

  it("numbers higher-level headings first where there isn't room for all", () => {
    const ticks = [
      { at: 0, level: 1 },
      { at: 20, level: 3 },
      { at: 30, level: 2 },
      { at: 60, level: 3 },
    ];
    expect(numbered(ticks, 16)).toEqual([true, false, true, true]);
  });

  it("leaves out one thing it can't find, and keeps the rest", () => {
    const reads = [
      () => alongLane(100, 1000, 100),
      () => {
        throw new RangeError("Position 900 out of range");
      },
      () => alongLane(Number.NaN, 1000, 100),
      () => alongLane(500, 1000, 100),
    ];
    expect(reads.map(found)).toEqual([10, null, null, 50]);
  });
});
