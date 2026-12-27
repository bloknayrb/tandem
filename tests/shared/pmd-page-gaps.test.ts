import { describe, expect, it } from "vitest";
import {
  classifyGaps,
  correctGap,
  gapStyle,
  snap64,
  withoutSoftHyphens,
} from "../../src/shared/pmd/page-gaps.js";

describe("snap64", () => {
  it("snaps to 1/64 px at zoom 1", () => {
    expect(snap64(10.005, 1)).toBe(10);
    expect(snap64(10.012, 1)).toBe(10 + 1 / 64);
  });

  it("snaps to 1/64 of a zoomed px", () => {
    // At zoom 0.5 a LayoutUnit is 1/32 CSS px.
    expect(snap64(10.02, 0.5)).toBe(10 + 1 / 32);
  });
});

describe("gapStyle", () => {
  it("sets a positive gap as the width", () => {
    // Sent a quarter LayoutUnit past the whole number of units it means.
    expect(gapStyle(20, 17, 1)).toEqual({ width: 3 + 0.25 / 64, marginStart: 0 });
  });

  it("sets a zero gap as a zero width", () => {
    expect(gapStyle(20, 20, 1)).toEqual({ width: 0, marginStart: 0 });
  });

  it("puts a negative gap in the margin, never in the width", () => {
    expect(gapStyle(20, 20.5, 1)).toEqual({ width: 0, marginStart: -0.5 - 0.25 / 64 });
  });

  it("snaps the gap itself to whole LayoutUnits, so a truncated width cannot drift", () => {
    const { width } = gapStyle(20, 17.003, 0.9);
    // A whole number of units plus the quarter that keeps truncation on it.
    expect(width * 64 * 0.9 - Math.trunc(width * 64 * 0.9)).toBeCloseTo(0.25, 6);
  });

  it("takes the gap from the snapped target", () => {
    expect(gapStyle(20.004, 17, 1).width).toBe(3 + 0.25 / 64);
  });
});

describe("correctGap", () => {
  it("moves the gap by how far the next word missed", () => {
    expect(correctGap({ width: 3, marginStart: 0 }, 20, 20.25, 1)).toEqual({
      width: 2.75 + 0.25 / 64,
      marginStart: 0,
    });
  });

  it("crosses into the margin when the gap turns negative", () => {
    expect(correctGap({ width: 0.25, marginStart: 0 }, 20, 20.5, 1)).toEqual({
      width: 0,
      marginStart: -0.25 - 0.25 / 64,
    });
  });

  it("reads a sent length back as the units it means", () => {
    const sent = gapStyle(20, 17, 0.9);
    expect(correctGap(sent, 20, 20, 0.9)).toEqual(sent);
  });

  it("rounds a fractional miss from the units applied, not the units sent", () => {
    // Sent as 3 units plus a quarter; the next word lands 0.3 unit short.
    const sent = { width: 3.25 / 64, marginStart: 0 };
    expect(correctGap(sent, 20, 20 - 0.3 / 64, 1)).toEqual(sent);
    // And 0.3 unit long, the other way.
    expect(correctGap(sent, 20, 20 + 0.3 / 64, 1)).toEqual(sent);
    // A negative gap likewise.
    const neg = { width: 0, marginStart: -3.25 / 64 };
    expect(correctGap(neg, 20, 20 - 0.3 / 64, 1)).toEqual(neg);
  });
});

describe("classifyGaps", () => {
  it("names collapsed spaces, a split word and a no-break space", () => {
    const out = classifyGaps(
      "a  break-inside:\u00a0b c",
      ["a", "break-", "inside:", "b", "c"],
      false,
    );
    expect(out?.classes).toEqual([
      { kind: "space" },
      { kind: "none" },
      { kind: "nbsp", count: 1 },
      { kind: "space" },
    ]);
    expect(out?.next).toBe(20);
  });

  it("counts no-break spaces, and leaves one on a justified line unclassified", () => {
    expect(classifyGaps("a\u00a0\u00a0b", ["a", "b"], false)?.classes).toEqual([
      { kind: "nbsp", count: 2 },
    ]);
    expect(classifyGaps("a\u00a0b c", ["a", "b"], true)).toBeNull();
  });

  it("reads a soft line end as one space", () => {
    expect(classifyGaps("a\nb", ["a", "b"], false)?.classes).toEqual([{ kind: "space" }]);
    // Each gap's own characters, as they stand in the text.
    expect(classifyGaps("a  b\u00a0c\nd", ["a", "b", "c", "d"], false)?.raw).toEqual([
      "  ",
      "\u00a0",
      "\n",
    ]);
  });

  it("names every spaced gap of a justified line justified, and keeps a split word", () => {
    const out = classifyGaps("one two-three", ["one", "two-", "three"], true);
    expect(out?.classes).toEqual([{ kind: "justified" }, { kind: "none" }]);
  });

  it("walks on from where the last line ended", () => {
    const text = "the cat the dog";
    const first = classifyGaps(text, ["the", "cat"], false);
    expect(classifyGaps(text, ["the", "dog"], false, first?.next)?.classes).toEqual([
      { kind: "space" },
    ]);
  });

  it("leaves a line with an empty word unmatched rather than scanning forever", () => {
    expect(classifyGaps("a b", [withoutSoftHyphens("\u00ad"), "b"], false)).toBeNull();
    expect(classifyGaps("a b", ["a", ""], false)).toBeNull();
  });

  it("never anchors a line's first word inside an earlier word", () => {
    const text = "within the margin; in the end";
    const out = classifyGaps(text, ["in", "the"], false);
    expect(out?.next).toBe(25);
    // A candidate whose walk fails gives way to the next one.
    expect(classifyGaps("inside the box; in the end", ["in", "the", "end"], false)?.next).toBe(26);
    // A line that begins after a hyphen still matches there.
    expect(classifyGaps("page-break here", ["break", "here"], false)?.next).toBe(15);
    // So does one after a dash or a slash.
    expect(classifyGaps("pages\u2014which lay", ["which", "lay"], false)?.next).toBe(15);
    expect(classifyGaps("pages\u2013which lay", ["which", "lay"], false)?.next).toBe(15);
    expect(classifyGaps("and/or so", ["or", "so"], false)?.next).toBe(9);
  });

  it("reads a word broken at a soft hyphen as two words with nothing between", () => {
    const text = withoutSoftHyphens("such as extra\u00adordinary words");
    expect(classifyGaps(text, ["as", "extra", "ordinary"], false, 5)?.classes).toEqual([
      { kind: "space" },
      { kind: "none" },
    ]);
  });

  it.each([
    ["a space and a no-break space", "a \u00a0b"],
    ["a thin space", "a\u2009b"],
    ["an ideographic space", "a\u3000b"],
    ["a carriage return", "a\r\nb"],
  ])("leaves a line unmatched for %s, never calling it justified", (_, text) => {
    expect(classifyGaps(text, ["a", "b"], false)).toBeNull();
  });

  it("gives up rather than guess when a word is not where it should be", () => {
    expect(classifyGaps("a b", ["a", "c"], false)).toBeNull();
    expect(classifyGaps("a b", ["x"], false)).toBeNull();
    expect(classifyGaps("a b", [], false)).toBeNull();
  });
});
