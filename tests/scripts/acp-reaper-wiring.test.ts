import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";

/**
 * The managed-agent engine test needs a real `tandem-reaper` and skips where
 * none is built. CI's `check-unit` job, which `check` requires, must therefore build one before its
 * Test step and forbid the skip, or the test would stop running unnoticed.
 */
const ROOT = path.resolve(import.meta.dirname, "../..");

interface Step {
  name?: string;
  run?: string;
  if?: string;
  env?: Record<string, string>;
  "continue-on-error"?: boolean;
}

const ci = parse(readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf-8")) as {
  jobs: Record<string, { steps: Step[] }>;
};
const steps = ci.jobs["check-unit"].steps;

describe("the managed-agent engine test runs under the real reaper in `check-unit`", () => {
  it("builds the reaper before the tests, unconditionally", () => {
    const build = steps.findIndex(
      (s) => s.run === "cargo build --release --manifest-path reaper/Cargo.toml",
    );
    expect(build, "check-unit no longer builds the reaper").toBeGreaterThan(-1);
    expect(build).toBeLessThan(steps.findIndex((s) => s.name === "Test"));
    expect(steps[build].if).toBeUndefined();
    expect(steps[build]["continue-on-error"]).toBeUndefined();
  });

  it("forbids the skip on the Test step", () => {
    expect(steps.find((s) => s.name === "Test")?.env?.TANDEM_REQUIRE_REAPER).toBe("1");
  });

  it("the engine test reads that variable and gates only the real-reaper case", () => {
    const src = readFileSync(path.join(ROOT, "tests/server/acp/acp-engine.test.ts"), "utf-8");
    expect(src).toContain('process.env.TANDEM_REQUIRE_REAPER === "1"');
    expect(src.match(/\.skipIf\(|\.skip\(|\.runIf\(/g)).toEqual([".skipIf("]);
  });
});
