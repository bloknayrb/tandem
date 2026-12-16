/**
 * The shared proximity-fade math (src/client/editor/proximity.ts), used by the
 * scroll pill and the selection popup. The scroll pill's own radii are pinned in
 * scroll-pill.test.ts; this file pins the curve with the selection popup's.
 */

import { describe, expect, it } from "vitest";
import {
  HIT_TEST_MIN_OPACITY,
  isHoverPointer,
  proximityFade,
  rectDistance,
} from "../../src/client/editor/proximity";
import {
  SELECTION_POPUP_FADE_FAR_PX as FAR,
  SELECTION_POPUP_FADE_NEAR_PX as NEAR,
} from "../../src/client/editor/toolbar/selection-toolbar";

describe("rectDistance", () => {
  const rect = { left: 100, top: 100, right: 200, bottom: 150 };

  it("is zero inside and on the edge", () => {
    expect(rectDistance(150, 120, rect)).toBe(0);
    expect(rectDistance(100, 150, rect)).toBe(0);
  });

  it("measures straight out from a side and diagonally from a corner", () => {
    expect(rectDistance(150, 170, rect)).toBe(20);
    expect(rectDistance(80, 120, rect)).toBe(20);
    expect(rectDistance(203, 154, rect)).toBe(5);
  });
});

describe("proximityFade with the selection popup's radii", () => {
  it("is solid within the near radius and invisible at and past the far one", () => {
    expect(proximityFade(0, NEAR, FAR)).toBe(1);
    expect(proximityFade(NEAR, NEAR, FAR)).toBe(1);
    expect(proximityFade(FAR, NEAR, FAR)).toBe(0);
    expect(proximityFade(FAR + 500, NEAR, FAR)).toBe(0);
  });

  it("treats an unknown distance as invisible", () => {
    expect(proximityFade(Number.POSITIVE_INFINITY, NEAR, FAR)).toBe(0);
    expect(proximityFade(Number.NaN, NEAR, FAR)).toBe(0);
  });

  it("fades monotonically, through half opacity at the midpoint", () => {
    let prev = Number.POSITIVE_INFINITY;
    for (let d = NEAR; d <= FAR; d += 2) {
      const v = proximityFade(d, NEAR, FAR);
      expect(v).toBeLessThanOrEqual(prev);
      prev = v;
    }
    expect(proximityFade((NEAR + FAR) / 2, NEAR, FAR)).toBeCloseTo(0.5, 5);
  });

  it("drops below the click-through threshold only near the far radius", () => {
    // The popup turns click-through under HIT_TEST_MIN_OPACITY. That must
    // happen in the last stretch of the ramp, not somewhere it still shows.
    const firstGhost = Array.from({ length: FAR - NEAR + 1 }, (_, i) => NEAR + i).find(
      (d) => Math.round(proximityFade(d, NEAR, FAR) * 100) / 100 < HIT_TEST_MIN_OPACITY,
    );
    expect(firstGhost).toBeDefined();
    expect(firstGhost as number).toBeGreaterThan(FAR - 15);
  });
});

describe("isHoverPointer", () => {
  it("accepts mouse and pen, and refuses touch and unknown types", () => {
    expect(isHoverPointer("mouse")).toBe(true);
    expect(isHoverPointer("pen")).toBe(true);
    expect(isHoverPointer("touch")).toBe(false);
    expect(isHoverPointer("")).toBe(false);
  });
});
