import { afterEach, describe, expect, it, vi } from "vitest";
import { alongLane, apart, numbered, whenQuiet } from "../../src/client/shell/console-scale";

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
});

describe("measuring", () => {
  afterEach(() => vi.useRealTimers());

  it("waits for typing to pause, then runs once", () => {
    vi.useFakeTimers();
    const run = vi.fn();
    const quiet = whenQuiet(run, 150);
    for (let key = 0; key < 50; key++) {
      quiet.poke();
      vi.advanceTimersByTime(60);
    }
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(300);
    expect(run).toHaveBeenCalledTimes(1);
    quiet.poke();
    quiet.cancel();
    vi.advanceTimersByTime(300);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
