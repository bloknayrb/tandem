import { describe, expect, it } from "vitest";
import { onlyCopy } from "../../src/client/editor/extensions/annotation-rebuilds";
import type { RelativeRange } from "../../src/shared/positions/types";

describe("a rebuilt comment none of whose anchors is on its words", () => {
  const rel = {} as RelativeRange;
  const known = { now: "big fox", past: [{ rel, text: "fox" }] };

  it("goes to the only copy of a text it held", () => {
    expect(onlyCopy(known, "a fox runs", "so a fox runs")).toEqual({
      range: { from: 5, to: 8 },
      text: "fox",
    });
  });

  it("prefers the text it held last", () => {
    expect(onlyCopy(known, "big fox", "a big fox")?.text).toBe("big fox");
  });

  it("goes nowhere when there are two copies, or there were", () => {
    expect(onlyCopy(known, "a fox b fox", "a fox b fox")).toBeNull();
    expect(onlyCopy(known, "a fox b fox", "a fox b ")).toBeNull();
    expect(onlyCopy(known, "a fox b", "a b")).toBeNull();
  });
});
