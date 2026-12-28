import { describe, expect, it } from "vitest";
import { clickLine } from "../../../src/client/editor/pmd-page-edit/click-line.js";

describe("clickLine", () => {
  const baselines = [100, 120, 140];

  it("aims a click above the first line, spacer included, at that line", () => {
    expect(clickLine(60, baselines)).toBe(99);
    expect(clickLine(95, baselines)).toBe(99);
  });

  it("aims a click in the lower half of a gap at the line below", () => {
    expect(clickLine(112, baselines)).toBe(119);
    expect(clickLine(135, baselines)).toBe(139);
  });

  it("leaves a click in the upper half of a gap to the line above's descent", () => {
    expect(clickLine(105, baselines)).toBeNull();
    expect(clickLine(110, baselines)).toBeNull();
  });

  it("leaves a click on a line's own box, or below the last baseline, alone", () => {
    expect(clickLine(99.5, baselines)).toBeNull();
    expect(clickLine(145, baselines)).toBeNull();
    expect(clickLine(50, [])).toBeNull();
  });
});
