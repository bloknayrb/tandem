import { describe, expect, it } from "vitest";
import {
  DEFAULT_GAP,
  PIP_GAP_PX,
  PIP_HEIGHT_PX,
  pruneMissing,
  resolveCollisions,
  spreadPips,
} from "../../src/client/panels/marginCollision";

describe("resolveCollisions", () => {
  it("returns an empty map for empty input", () => {
    expect(resolveCollisions([])).toEqual(new Map());
  });

  it("passes non-overlapping bubbles through unchanged", () => {
    const result = resolveCollisions([
      { id: "a", top: 0, height: 40 },
      { id: "b", top: 100, height: 40 },
    ]);
    expect(result.get("a")).toBe(0);
    expect(result.get("b")).toBe(100);
  });

  it("pushes the second bubble down when overlapping the first", () => {
    // a occupies [10, 60), b's natural top is 30 — overlaps.
    // With default gap=6, b should land at 10+50+6 = 66.
    const result = resolveCollisions([
      { id: "a", top: 10, height: 50 },
      { id: "b", top: 30, height: 40 },
    ]);
    expect(result.get("a")).toBe(10);
    expect(result.get("b")).toBe(66);
  });

  it("cascades pushes through a stack of overlapping bubbles", () => {
    // All three would render at the same y; sweep stacks them.
    const result = resolveCollisions(
      [
        { id: "a", top: 0, height: 30 },
        { id: "b", top: 5, height: 30 },
        { id: "c", top: 10, height: 30 },
      ],
      { gap: 4 },
    );
    expect(result.get("a")).toBe(0);
    expect(result.get("b")).toBe(34); // 0 + 30 + 4
    expect(result.get("c")).toBe(68); // 34 + 30 + 4
  });

  it("respects the gap option", () => {
    const result = resolveCollisions(
      [
        { id: "a", top: 0, height: 20 },
        { id: "b", top: 5, height: 20 },
      ],
      { gap: 20 },
    );
    expect(result.get("b")).toBe(40); // 0 + 20 + 20
  });

  it("sorts unordered input by raw top before sweeping", () => {
    // 'b' comes first in input but has a higher raw top.
    const result = resolveCollisions([
      { id: "b", top: 100, height: 30 },
      { id: "a", top: 0, height: 30 },
    ]);
    expect(result.get("a")).toBe(0);
    expect(result.get("b")).toBe(100);
  });

  it("breaks ties stably by original input index", () => {
    const result = resolveCollisions(
      [
        { id: "first", top: 50, height: 20 },
        { id: "second", top: 50, height: 20 },
      ],
      { gap: 5 },
    );
    expect(result.get("first")).toBe(50);
    expect(result.get("second")).toBe(75); // 50 + 20 + 5
  });

  it("pushes against previous known bubbles even when the bubble's own height is unknown", () => {
    // Previous bubble's bottom is the cursor; an unknown-height bubble still
    // respects that cursor (so it doesn't visually overlap a measured
    // bubble). It just doesn't advance the cursor itself.
    const result = resolveCollisions([
      { id: "a", top: 0, height: 40 },
      { id: "b", top: 10, height: undefined },
      { id: "c", top: 20, height: 30 },
    ]);
    expect(result.get("a")).toBe(0);
    // a's bottom is 0+40+6=46; b is clamped up to 46.
    expect(result.get("b")).toBe(46);
    // b had no height → cursor stayed at 46 → c is also clamped to 46.
    expect(result.get("c")).toBe(46);
  });

  it("does not push the next bubble down when the current bubble's height is unknown", () => {
    // If the FIRST bubble has unknown height, the cursor never advances, so
    // the second bubble can sit at its natural top.
    const result = resolveCollisions([
      { id: "a", top: 0, height: undefined },
      { id: "b", top: 10, height: 30 },
    ]);
    expect(result.get("a")).toBe(0);
    expect(result.get("b")).toBe(10);
  });

  it("ignores non-finite tops", () => {
    const result = resolveCollisions([
      { id: "ghost", top: Number.NaN, height: 40 },
      { id: "real", top: 0, height: 40 },
    ]);
    expect(result.has("ghost")).toBe(false);
    expect(result.get("real")).toBe(0);
  });

  it("ignores non-finite heights but still emits the bubble", () => {
    const result = resolveCollisions([
      { id: "a", top: 0, height: Number.NaN },
      { id: "b", top: 5, height: 30 },
    ]);
    expect(result.get("a")).toBe(0);
    // a's height is unusable → cursor stays at -Infinity → b is at its natural top.
    expect(result.get("b")).toBe(5);
  });

  it("treats zero or negative heights as unmeasured", () => {
    const result = resolveCollisions([
      { id: "a", top: 0, height: 0 },
      { id: "b", top: 5, height: 30 },
    ]);
    expect(result.get("a")).toBe(0);
    expect(result.get("b")).toBe(5);
  });
});

describe("pruneMissing", () => {
  it("removes entries not in placeableIds", () => {
    const heights = new Map([
      ["a", 10],
      ["b", 20],
      ["c", 30],
    ]);
    const removed = pruneMissing(heights, new Set(["a", "c"]));
    expect(removed).toBe(1);
    expect(heights.has("b")).toBe(false);
    expect(heights.get("a")).toBe(10);
    expect(heights.get("c")).toBe(30);
  });

  it("returns 0 when nothing to prune", () => {
    const heights = new Map([["a", 10]]);
    expect(pruneMissing(heights, new Set(["a", "b"]))).toBe(0);
    expect(heights.size).toBe(1);
  });

  it("keeps heights bounded across 1000 add-then-remove cycles", () => {
    // Simulate long-session churn: each cycle adds a new annotation id and
    // measurement, then the prior annotations leave the `placeable` set
    // (accepted/dismissed/removed). After pruning each cycle, `heights.size`
    // should stay at the steady-state size of the placeable set — never grow
    // unboundedly.
    const heights = new Map<string, number>();
    const STEADY_STATE = 3;
    const ids: string[] = [];
    for (let i = 0; i < 1000; i++) {
      const id = `ann-${i}`;
      ids.push(id);
      heights.set(id, 42);
      const placeableIds = new Set(ids.slice(-STEADY_STATE));
      pruneMissing(heights, placeableIds);
      expect(heights.size).toBeLessThanOrEqual(STEADY_STATE);
    }
    expect(heights.size).toBe(STEADY_STATE);
  });
});

describe("pruneMissing — shared by the heights Map and the pins Set", () => {
  it("prunes a Set as well as a Map (one helper, two collection shapes)", () => {
    // `MarginColumn` prunes measured heights (a Map) and pinned ids (a Set)
    // through this one helper; both satisfy `{ keys(); delete() }`.
    const pins = new Set(["a", "b", "c"]);
    expect(pruneMissing(pins, new Set(["a", "c"]))).toBe(1);
    expect([...pins].sort()).toEqual(["a", "c"]);
  });

  it("clears a Set entirely when nothing is known", () => {
    const pins = new Set(["a", "b"]);
    expect(pruneMissing(pins, new Set())).toBe(2);
    expect(pins.size).toBe(0);
  });

  it("exports DEFAULT_GAP so the pressure sweep cannot drift from the real one", () => {
    // A duplicated literal would let the simulated sweep in marginPressure and
    // the real sweep here disagree about whether a stack fits.
    expect(DEFAULT_GAP).toBeGreaterThan(0);
    const twoTight = resolveCollisions([
      { id: "a", top: 0, height: 10 },
      { id: "b", top: 0, height: 10 },
    ]);
    expect(twoTight.get("b")).toBe(10 + DEFAULT_GAP);
  });
});

describe("spreadPips", () => {
  const size = { height: 20, gap: 0 };

  it("leaves dots alone when their lines are far enough apart", () => {
    const pips = [
      { id: "b", top: 100 },
      { id: "a", top: 40 },
    ];
    expect([...spreadPips(pips, size)]).toEqual([
      ["a", 40],
      ["b", 100],
    ]);
  });

  it("centres a same-line run on its line instead of stacking it below", () => {
    const tops = spreadPips(
      ["a", "b", "c"].map((id) => ({ id, top: 100 })),
      size,
    );
    expect([...tops]).toEqual([
      ["a", 80],
      ["b", 100],
      ["c", 120],
    ]);
  });

  it("stops at the top of the column", () => {
    const tops = spreadPips(
      ["a", "b", "c"].map((id) => ({ id, top: 5 })),
      size,
    );
    expect([...tops.values()]).toEqual([0, 20, 40]);
  });

  it("merges a run that spreads into its neighbour", () => {
    // Alone, a+b would sit at 90 and 110, over c at 121.
    const tops = spreadPips(
      [
        { id: "a", top: 100 },
        { id: "b", top: 100 },
        { id: "c", top: 121 },
      ],
      size,
    );
    expect([...tops.values()]).toEqual([87, 107, 127]);
  });

  it("never overlaps, keeps line order, and skips an unplaced dot", () => {
    // A fixed pseudo-random spread, dense enough to merge runs repeatedly.
    let seed = 7;
    const pips = Array.from({ length: 60 }, (_, i) => {
      seed = (seed * 48271) % 2147483647;
      return { id: `p${i}`, top: seed % 900 };
    });
    const tops = spreadPips([...pips, { id: "lost", top: Number.NaN }]);
    expect(tops.has("lost")).toBe(false);
    const order = [...pips].sort((a, b) => a.top - b.top).map((p) => p.id);
    expect([...tops.keys()]).toEqual(order);
    const placed = [...tops.values()];
    expect(placed[0]).toBeGreaterThanOrEqual(0);
    for (let i = 1; i < placed.length; i++) {
      expect(placed[i] - placed[i - 1]).toBeGreaterThanOrEqual(PIP_HEIGHT_PX + PIP_GAP_PX - 1e-6);
    }
  });
});
