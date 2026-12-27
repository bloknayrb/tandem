/**
 * The outline's current-section search (`outline-scroll-spy.ts`).
 *
 * The reference below is the rule in words: the last visible, measurable
 * heading whose top is at or above the line. The search must agree with it on
 * every input where tops are in document order, and must do so in a bounded
 * number of measurements, which is the point of having it.
 */

import { describe, expect, it } from "vitest";
import {
  collapsedHeadingPositions,
  sectionAtThreshold,
} from "../../src/client/components/outline-scroll-spy";

type Top = number | null | "throws";

function reference(tops: readonly Top[], hidden: ReadonlySet<number>, threshold: number): number {
  let found = -1;
  for (let i = 0; i < tops.length; i++) {
    const top = tops[i];
    if (hidden.has(i) || top === null || top === "throws") continue;
    if (top <= threshold) found = i;
  }
  return found;
}

function run(tops: readonly Top[], hidden: ReadonlySet<number>, threshold: number) {
  let calls = 0;
  const found = sectionAtThreshold(
    tops.length,
    (i) => hidden.has(i),
    (i) => {
      calls += 1;
      const top = tops[i];
      if (top === "throws") throw new RangeError("position out of range");
      // A hidden heading measures as a zero box; the search must never ask.
      if (hidden.has(i)) throw new Error(`measured hidden heading ${i}`);
      return top;
    },
    threshold,
  );
  return { found, calls };
}

/** Deterministic pseudo-random numbers, so a failure reproduces. */
function rng(seed: number) {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe("sectionAtThreshold", () => {
  it("answers -1 for no headings, and for headings all below the line", () => {
    expect(run([], new Set(), 48).found).toBe(-1);
    expect(run([60, 200, 900], new Set(), 48).found).toBe(-1);
  });

  it("takes a heading exactly on the line, and the last of several at one height", () => {
    expect(run([10, 48, 49], new Set(), 48).found).toBe(1);
    expect(run([10, 30, 30, 30, 70], new Set(), 48).found).toBe(3);
    expect(run([48, 48, 48], new Set(), 48).found).toBe(2);
  });

  it("agrees with the rule on random ordered tops, with hidden runs, unmeasurable ones and a stale tail", () => {
    const next = rng(20261227);
    for (let round = 0; round < 3000; round++) {
      const n = Math.floor(next() * 40);
      const tops: Top[] = [];
      let y = -500 + next() * 400;
      for (let i = 0; i < n; i++) {
        y += next() < 0.2 ? 0 : next() * 120;
        tops.push(Math.round(y));
      }
      const hidden = new Set<number>();
      for (let i = 0; i < n; i++) if (next() < 0.25) hidden.add(i);
      for (let i = 0; i < n; i++) if (next() < 0.1) tops[i] = null;
      // Positions an edit removed are the end of the list.
      const staleFrom = next() < 0.3 ? Math.floor(next() * (n + 1)) : n;
      for (let i = staleFrom; i < n; i++) tops[i] = "throws";
      const threshold = Math.round(-600 + next() * 1500);
      expect(
        run(tops, hidden, threshold).found,
        `round ${round}: tops ${JSON.stringify(tops)} hidden ${[...hidden]} line ${threshold}`,
      ).toBe(reference(tops, hidden, threshold));
    }
  });

  it("never measures a hidden heading", () => {
    // `run` throws from the measurer if one is asked for, which the search
    // would read as stale; the reference then disagrees.
    const tops = [0, 10, 20, 30, 40, 50, 60, 70];
    const hidden = new Set([1, 2, 3, 5, 6]);
    for (let line = -10; line <= 80; line += 5) {
      expect(run(tops, hidden, line).found).toBe(reference(tops, hidden, line));
    }
  });

  it("measures about log2(n) headings, not all of them", () => {
    const tops = Array.from({ length: 3000 }, (_, i) => i * 40 - 60_000);
    for (const line of [-70_000, -60_000, 48, 10_000, 70_000]) {
      const { found, calls } = run(tops, new Set(), line);
      expect(found).toBe(reference(tops, new Set(), line));
      expect(calls).toBeLessThanOrEqual(15);
    }
  });

  it("stays bounded when one collapsed heading hides all the rest", () => {
    const tops = Array.from({ length: 3000 }, (_, i) => (i === 0 ? 10 : 0));
    const hidden = new Set(Array.from({ length: 2999 }, (_, i) => i + 1));
    const { found, calls } = run(tops, hidden, 48);
    expect(found).toBe(0);
    expect(calls).toBeLessThanOrEqual(2);
  });
});

describe("collapsedHeadingPositions", () => {
  const h = (pos: number, level: number) => ({ pos, level, hash: `h${pos}` });

  it("is empty with no plugin state and with nothing collapsed", () => {
    expect(collapsedHeadingPositions(undefined).size).toBe(0);
    expect(
      collapsedHeadingPositions({ headings: [h(0, 1), h(10, 2)], collapsed: new Set() }).size,
    ).toBe(0);
  });

  it("hides deeper headings up to the next one of the same level or higher", () => {
    const headings = [h(0, 1), h(10, 2), h(20, 3), h(30, 2), h(40, 1), h(50, 2)];
    expect([...collapsedHeadingPositions({ headings, collapsed: new Set(["h10"]) })]).toEqual([20]);
    expect([...collapsedHeadingPositions({ headings, collapsed: new Set(["h0"]) })]).toEqual([
      10, 20, 30,
    ]);
  });

  it("a collapsed heading inside a collapsed section stays hidden and ends nothing", () => {
    const headings = [h(0, 1), h(10, 2), h(20, 3), h(30, 2), h(40, 1)];
    expect([...collapsedHeadingPositions({ headings, collapsed: new Set(["h0", "h10"]) })]).toEqual(
      [10, 20, 30],
    );
  });

  it("a collapsed heading is itself visible", () => {
    const headings = [h(0, 2), h(10, 2)];
    expect(collapsedHeadingPositions({ headings, collapsed: new Set(["h0", "h10"]) }).size).toBe(0);
  });
});
