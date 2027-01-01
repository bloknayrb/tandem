import { describe, expect, it } from "vitest";
import { SLOW_LOG_MS, StepClock } from "../../src/server/file-io/pmd/slow-layout.js";

function clockAt(times: number[]): StepClock {
  const queue = [...times];
  return new StepClock(0, () => queue.shift() ?? 0);
}

describe("StepClock", () => {
  it("prints nothing for a layout under the limit", () => {
    const clock = clockAt([10, 20]);
    clock.mark("merge");
    clock.mark("engine");
    expect(clock.line(SLOW_LOG_MS - 1, 1)).toBeNull();
  });

  it("names each step's own time and which layout of the worker it was", () => {
    const clock = clockAt([40, 1140, 1190, 1231]);
    clock.mark("merge");
    clock.mark("engine");
    clock.mark("record");
    clock.mark("runs");
    expect(clock.line(1231, 1)).toBe(
      "[pmd-pages] slow layout 1231 ms (layout 1 of this worker): merge 40, engine 1100, record 50, runs 41",
    );
  });

  it("logs only a slow layout", () => {
    const lines: string[] = [];
    const clock = clockAt([10, 1300]);
    clock.mark("merge");
    clock.mark("engine");
    clock.logIfSlow(999, 1, (l) => lines.push(l));
    clock.logIfSlow(1300, 2, (l) => lines.push(l));
    expect(lines).toEqual([
      "[pmd-pages] slow layout 1300 ms (layout 2 of this worker): merge 10, engine 1290",
    ]);
  });

  it("totals from the start it was given", () => {
    const clock = new StepClock(100, () => 1331.4);
    expect(clock.total()).toBe(1231);
  });
});
