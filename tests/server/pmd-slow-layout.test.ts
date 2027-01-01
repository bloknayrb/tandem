import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SLOW_LOG_MS, StepClock } from "../../src/server/file-io/pmd/slow-layout.js";

function clockAt(times: number[], source: "live" | "disk" = "live"): StepClock {
  const queue = [...times];
  return new StepClock(0, source, () => queue.shift() ?? 0);
}

describe("StepClock", () => {
  it("prints nothing for a layout under the limit", () => {
    const clock = clockAt([10, 20]);
    clock.mark("merge");
    clock.mark("engine");
    expect(clock.line(SLOW_LOG_MS - 1, 1)).toBeNull();
  });

  it("names each step's own time, the source, and which layout of the worker it was", () => {
    const clock = clockAt([40, 42, 60, 1140, 1170, 1190, 1215, 1231]);
    for (const step of [
      "merge",
      "key",
      "prepare",
      "engine",
      "parse",
      "record",
      "hits",
      "runs",
    ] as const)
      clock.mark(step);
    expect(clock.line(1231, 1)).toBe(
      "[pmd-pages] slow live layout 1231 ms (1 engines built by this worker): " +
        "merge 40, key 2, prepare 18, engine 1080, parse 30, record 20, hits 25, runs 16, rest 0",
    );
  });

  // PR 3014 review: a step that did not run (no hits wanted, a record that
  // threw) is missing, and the steps must still add up to the total.
  it("prints what no mark closed as rest, so the steps add up", () => {
    const clock = clockAt([5, 1100], "disk");
    clock.mark("prepare");
    clock.mark("engine");
    expect(clock.line(1240, 3)).toBe(
      "[pmd-pages] slow disk layout 1240 ms (3 engines built by this worker): prepare 5, engine 1095, rest 140",
    );
  });

  it("logs only a slow layout", () => {
    const lines: string[] = [];
    const clock = clockAt([10, 1300]);
    clock.mark("merge");
    clock.mark("engine");
    clock.logIfSlow(999, 1, false, (l) => lines.push(l));
    clock.logIfSlow(1300, 2, false, (l) => lines.push(l));
    expect(lines).toEqual([
      "[pmd-pages] slow live layout 1300 ms (2 engines built by this worker): merge 10, engine 1290, rest 0",
    ]);
  });

  // PR 3014 review 2: each step rounded on its own let the line add up to
  // more than its total; marks are whole ms from the start, printed as differences.
  it("adds up to its total however the steps round", () => {
    const clock = clockAt([125.5, 251, 376.5, 502, 627.5, 753, 878.5, 1004], "disk");
    for (const step of [
      "prepare",
      "engine",
      "parse",
      "record",
      "hits",
      "runs",
      "merge",
      "key",
    ] as const)
      clock.mark(step);
    const text = clock.line(1004, 1) ?? "";
    const sum = [...text.split(": ")[1].matchAll(/ (\d+)/g)].reduce((t, m) => t + Number(m[1]), 0);
    expect(sum).toBe(1004);
  });

  it("says when the slow layout failed", () => {
    const clock = clockAt([1200]);
    clock.mark("merge");
    expect(clock.line(1250, 0, true)).toBe(
      "[pmd-pages] slow live layout 1250 ms, failed (0 engines built by this worker): merge 1200, rest 50",
    );
  });

  it("totals from the start it was given", () => {
    const clock = new StepClock(100, "live", () => 1331.4);
    expect(clock.total()).toBe(1231);
  });

  // Read as text: the client's mode.ts is not importable from a server test.
  it("logs from the client's own limit (rule 7's MAX_LAYOUT_MS)", () => {
    const mode = readFileSync("src/client/editor/pmd-page-edit/mode.ts", "utf8");
    const limit = /export const MAX_LAYOUT_MS = (\d+);/.exec(mode);
    expect(limit?.[1]).toBeDefined();
    expect(Number(limit?.[1])).toBe(SLOW_LOG_MS);
  });
});
