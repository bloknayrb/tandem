import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { compareTests, EXIT_CANNOT_EVALUATE } from "../../scripts/ci/e2e-shard-anchor.mjs";

const ROOT = path.resolve(import.meta.dirname, "../..");

/** A Playwright JSON report, cut to the fields the anchor reads; `null` = never started. */
function report(tests: Record<string, string | null>) {
  const specs = Object.entries(tests).map(([id, status]) => ({
    id,
    title: id,
    file: "a.spec.ts",
    line: 1,
    tests: [{ projectId: "", results: status === null ? [] : [{ status }] }],
  }));
  // Half in the file suite and half in a nested `describe`, as Playwright writes them.
  return { suites: [{ specs: specs.slice(1), suites: [{ specs: specs.slice(0, 1) }] }] };
}

const listed = report({ a: null, b: null, c: null });

describe("compareTests", () => {
  it("passes when the shards together ran every listed test, whatever the result", () => {
    // A failure is Playwright's to report, and a `test.skip` carries a result.
    const reports = [report({ a: "passed", b: "failed" }), report({ c: "skipped" })];
    expect(compareTests(listed, reports)).toEqual({ code: 0, checked: 3, missing: [] });
  });

  it("names the tests of a shard that never ran, even when another ran twice", () => {
    const first = report({ a: "passed", b: "passed" });
    const v = compareTests(listed, [first, first]);
    expect(v.code).toBe(1);
    expect(v.missing).toEqual(["a.spec.ts:1 c"]);
  });

  it("does not count a test that was reported but never started", () => {
    expect(compareTests(listed, [report({ a: "passed", b: "passed", c: null })]).code).toBe(1);
  });

  it("cannot evaluate an empty list or no reports", () => {
    expect(compareTests({ suites: [] }, [report({ a: "passed" })]).code).toBe(EXIT_CANNOT_EVALUATE);
    expect(compareTests(listed, []).code).toBe(EXIT_CANNOT_EVALUATE);
  });
});

describe("the script", () => {
  it.each([
    ["no report", []],
    ["an unreadable report", ["no-such-report.json"]],
    ["an unknown flag", ["package.json", "--shards=1/3"]],
  ])("exits 3 on %s", (_label, args) => {
    const r = spawnSync(
      process.execPath,
      [path.join(ROOT, "scripts/ci/e2e-shard-anchor.mjs"), ...args],
      { encoding: "utf8" },
    );
    expect(r.status, r.stderr).toBe(EXIT_CANNOT_EVALUATE);
    expect(r.stderr).toContain("This is not a pass.");
  });
});

describe("a committed test.only", () => {
  it("fails the run in CI, because the anchor's own list would hide the rest too", () => {
    const config = readFileSync(path.join(ROOT, "playwright.config.ts"), "utf8");
    expect(config).toMatch(/^ {2}forbidOnly: !!process\.env\.CI,$/m);
  });
});
