import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  _computeNextPositionsForTesting as computeNextPositions,
  createScheduler,
  leaderRowY,
  _mapsEqualForTesting as mapsEqual,
} from "../../src/client/hooks/useMarginPositions.svelte.js";
import type { Annotation } from "../../src/shared/types.js";

/**
 * Position tracking ships in PR 1 (#649). The full composable depends on
 * Svelte runes + a real ProseMirror view + a Y.Doc, so we exercise that
 * end-to-end through Playwright and manual smoke. The pure-logic primitives
 * (`mapsEqual`, `computeNextPositions`, `createScheduler`) ARE unit-tested
 * here — they gate downstream re-renders and silent-failure signals, and
 * getting them wrong causes UI thrashing or systemic-failure blind spots
 * that are hard to diagnose at runtime.
 */

function ann(id: string, overrides: Partial<Annotation> = {}): Annotation {
  return {
    id,
    type: "comment",
    author: "claude",
    status: "pending",
    range: { from: 0, to: 1 },
    content: "",
    timestamp: 0,
    ...overrides,
  } as Annotation;
}

/** A line of text 20px tall. */
const row = (top: number) => ({ top, bottom: top + 20 });

describe("useMarginPositions / mapsEqual", () => {
  it("treats two empty maps as equal", () => {
    expect(mapsEqual(new Map(), new Map())).toBe(true);
  });

  it("considers identical maps equal", () => {
    const a = new Map([
      ["a", 100],
      ["b", 200],
    ]);
    const b = new Map([
      ["a", 100],
      ["b", 200],
    ]);
    expect(mapsEqual(a, b)).toBe(true);
  });

  it("considers subpixel jitter (≤0.5px) equal — prevents UI thrash from layout reflow", () => {
    const a = new Map([["x", 100]]);
    const b = new Map([["x", 100.3]]);
    expect(mapsEqual(a, b)).toBe(true);
  });

  it("considers shifts >0.5px unequal — real position changes must propagate", () => {
    const a = new Map([["x", 100]]);
    const b = new Map([["x", 101]]);
    expect(mapsEqual(a, b)).toBe(false);
  });

  it("considers maps with different sizes unequal", () => {
    const a = new Map([["x", 100]]);
    const b = new Map([
      ["x", 100],
      ["y", 200],
    ]);
    expect(mapsEqual(a, b)).toBe(false);
  });

  it("considers maps with same size but different keys unequal", () => {
    const a = new Map([["x", 100]]);
    const b = new Map([["y", 100]]);
    expect(mapsEqual(a, b)).toBe(false);
  });
});

describe("leaderRowY", () => {
  it("sits just under a line of text", () => {
    expect(leaderRowY({ top: 100, bottom: 122 })).toBe(127);
    expect(leaderRowY({ top: 100, bottom: 122, isTight: true })).toBe(124);
  });

  it("stays near the top of something tall, such as a picture", () => {
    expect(leaderRowY({ top: 100, bottom: 700 })).toBe(112);
  });
});

describe("useMarginPositions / computeNextPositions", () => {
  it("gives the row's height apart from the card's top, from the same origin", () => {
    const r = computeNextPositions(
      [ann("a")],
      () => ({ from: 0, to: 1 }),
      () => ({ top: 150, bottom: 180 }),
      () => 50,
    );
    expect(r.positions.get("a")).toBe(100);
    expect(r.rowYs.get("a")).toBe(135);
  });

  it("returns empty result for empty annotation list", () => {
    const r = computeNextPositions(
      [],
      () => ({ from: 0, to: 0 }),
      () => row(0),
      () => 0,
    );
    expect(r.positions.size).toBe(0);
    expect(r.attempted).toBe(0);
    expect(r.thrown).toBe(0);
  });

  it("does NOT count null-range annotations as attempted (they aren't anchor-staleness signals)", () => {
    const r = computeNextPositions(
      [ann("a"), ann("b"), ann("c")],
      () => null,
      () => row(0),
      () => 0,
    );
    expect(r.positions.size).toBe(0);
    expect(r.attempted).toBe(0);
    expect(r.thrown).toBe(0);
  });

  it("sets position relative to layerTop and counts attempted", () => {
    const r = computeNextPositions(
      [ann("a")],
      () => ({ from: 5, to: 10 }),
      () => row(150),
      () => 50,
    );
    expect(r.positions.get("a")).toBe(100);
    expect(r.attempted).toBe(1);
    expect(r.thrown).toBe(0);
  });

  it("reads getLayerTop per iteration, not once before the loop (read-consistency contract)", () => {
    // The layer rect and each annotation's top must observe the
    // same layout. We model a layer whose top differs per call (50, 80, 110)
    // against a constant top of 150. Per-iteration reading yields
    // 150-50, 150-80, 150-110 → 100/70/40. The regression this guards is a
    // refactor that hoists getLayerTop() above the loop: it would increment
    // `call` once (capturing 50) and return 100/100/100, failing b and c.
    // (All inputs succeed here, so getLayerTop is called once per annotation.)
    let call = 0;
    const layerTops = [50, 80, 110];
    const r = computeNextPositions(
      [ann("a"), ann("b"), ann("c")],
      () => ({ from: 0, to: 0 }),
      () => row(150),
      () => layerTops[call++],
    );
    expect(r.positions.get("a")).toBe(100);
    expect(r.positions.get("b")).toBe(70);
    expect(r.positions.get("c")).toBe(40);
    expect(r.attempted).toBe(3);
    expect(r.thrown).toBe(0);
    expect(call).toBe(3); // one read per placed annotation, in order
  });

  it("calls getLayerTop once per placed annotation, skipping throws (per-iteration × throw)", () => {
    // getLayerTop() sits on the success path (RHS of positions.set), so a
    // thrown lookup must NOT consume a layerTops entry. Here `b` throws:
    // `a` pairs with layerTops[0]=50 → 100, and `c` pairs with the NEXT entry
    // layerTops[1]=80 → 70 (not [2]). If a refactor read layer tops eagerly or
    // off a shared counter that advanced on the throw, `c` would mispair.
    let layerCall = 0;
    const layerTops = [50, 80];
    let coordsCall = 0;
    const r = computeNextPositions(
      [ann("a"), ann("b"), ann("c")],
      () => ({ from: 0, to: 0 }),
      () => {
        coordsCall++;
        if (coordsCall === 2) throw new Error("stale position");
        return row(150);
      },
      () => layerTops[layerCall++],
    );
    expect(r.positions.get("a")).toBe(100); // 150 - 50
    expect(r.positions.has("b")).toBe(false); // threw
    expect(r.positions.get("c")).toBe(70); // 150 - 80, the second (not third) read
    expect(r.attempted).toBe(3);
    expect(r.thrown).toBe(1);
    expect(layerCall).toBe(2); // only the two placed annotations consumed a read
  });

  it("skips annotations where the top is NaN (would defeat mapsEqual tolerance)", () => {
    const r = computeNextPositions(
      [ann("a")],
      () => ({ from: 0, to: 0 }),
      () => row(Number.NaN),
      () => 0,
    );
    expect(r.positions.has("a")).toBe(false);
    expect(r.attempted).toBe(1);
    expect(r.thrown).toBe(0);
  });

  it("skips annotations where the top is Infinity (degenerate layout)", () => {
    const r = computeNextPositions(
      [ann("a")],
      () => ({ from: 0, to: 0 }),
      () => row(Number.POSITIVE_INFINITY),
      () => 0,
    );
    expect(r.positions.has("a")).toBe(false);
    expect(r.attempted).toBe(1);
  });

  it("counts thrown when the lookup throws — one stale anchor doesn't blank the column", () => {
    let call = 0;
    const r = computeNextPositions(
      [ann("a"), ann("b"), ann("c")],
      () => ({ from: 0, to: 0 }),
      () => {
        call++;
        if (call === 2) throw new Error("stale position");
        return row(100);
      },
      () => 0,
    );
    expect(r.positions.has("a")).toBe(true);
    expect(r.positions.has("b")).toBe(false);
    expect(r.positions.has("c")).toBe(true);
    expect(r.attempted).toBe(3);
    expect(r.thrown).toBe(1);
  });

  it("reports thrown === attempted when every lookup throws — caller uses this as systemic signal", () => {
    const r = computeNextPositions(
      [ann("a"), ann("b"), ann("c")],
      () => ({ from: 0, to: 0 }),
      () => {
        throw new Error("view detached");
      },
      () => 0,
    );
    expect(r.positions.size).toBe(0);
    expect(r.attempted).toBe(3);
    expect(r.thrown).toBe(3);
  });

  it("does not raise the systemic signal when some throw and some succeed", () => {
    let call = 0;
    const r = computeNextPositions(
      [ann("a"), ann("b"), ann("c")],
      () => ({ from: 0, to: 0 }),
      () => {
        call++;
        if (call % 2 === 0) throw new Error("stale");
        return row(100);
      },
      () => 0,
    );
    expect(r.attempted).toBe(3);
    expect(r.thrown).toBe(1);
    // attempted !== thrown so caller will NOT warn
    expect(r.thrown === r.attempted).toBe(false);
  });
});

describe("useMarginPositions / createScheduler", () => {
  let rafCallbacks: Map<number, FrameRequestCallback>;
  let nextRafId: number;

  beforeEach(() => {
    rafCallbacks = new Map();
    nextRafId = 1;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback): number => {
      const id = nextRafId++;
      rafCallbacks.set(id, cb);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number): void => {
      rafCallbacks.delete(id);
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function flushRaf(): void {
    const pending = Array.from(rafCallbacks.entries());
    rafCallbacks.clear();
    for (const [, cb] of pending) cb(performance.now());
  }

  it("fires the callback once per schedule()", () => {
    const fn = vi.fn();
    const s = createScheduler(fn);
    s.schedule();
    flushRaf();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("coalesces multiple schedule() calls in the same tick into one frame", () => {
    const fn = vi.fn();
    const s = createScheduler(fn);
    s.schedule();
    s.schedule();
    s.schedule();
    flushRaf();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("cancel() prevents a pending frame from firing", () => {
    const fn = vi.fn();
    const s = createScheduler(fn);
    s.schedule();
    s.cancel();
    flushRaf();
    expect(fn).not.toHaveBeenCalled();
  });

  it("schedule after cancel queues a new frame", () => {
    const fn = vi.fn();
    const s = createScheduler(fn);
    s.schedule();
    s.cancel();
    s.schedule();
    flushRaf();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("re-scheduling after the frame fires queues another", () => {
    const fn = vi.fn();
    const s = createScheduler(fn);
    s.schedule();
    flushRaf();
    s.schedule();
    flushRaf();
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("cancel() is a no-op when nothing is scheduled", () => {
    const fn = vi.fn();
    const s = createScheduler(fn);
    expect(() => s.cancel()).not.toThrow();
    flushRaf();
    expect(fn).not.toHaveBeenCalled();
  });
});
