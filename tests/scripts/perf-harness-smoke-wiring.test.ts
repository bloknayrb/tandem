import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { evaluateReport, SMOKE_ANNOTATION } from "../../scripts/ci/perf-smoke-anchor.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * The `perf-harness-smoke` job (#1825): `npm run perf:gate` end to end on
 * every PR, in smoke mode, so the v1.0 perf harness cannot rot unseen again
 * (#1329 found it un-runnable twice in a row).
 *
 * The job is ADVISORY: a red run blocks nothing. ADR-051: the job does the
 * work, and this test, inside `check`, pins its shape and the switch it
 * flips, so removing or disarming it turns a required check red.
 *
 * What this pins:
 *  - the job's key set and every step object, exactly, so a `needs`, `if`,
 *    `continue-on-error`, `shell`, `env`, step timeout or an argument
 *    appended to a `run` (`|| true`, `--grep`, `--pass-with-no-tests`)
 *    changes an object and fails;
 *  - the `perf:gate` script by exact equality;
 *  - the spec's smoke switch: read once, needing both `TANDEM_PERF_SMOKE=1`
 *    and `CI=true`, and used only to label output and skip
 *    `assertThresholds`, whose body is the four timing expects and nothing
 *    else; and the spec has no `.skip`, `.fixme` or `.only`;
 *  - the perf config's `retries: 0`;
 *  - the anchor's verdicts on synthetic reports.
 *
 * What this cannot pin: that a red run blocks a merge (only branch
 * protection does), or that the harness measures the right thing.
 *
 * ADR-051 rule 5, one owner per fact. Not re-asserted here: the perf
 * config's ports, preflight and outDir (`e2e-guard-wiring.test.ts`); the
 * `npm ci --ignore-scripts` spelling and site count
 * (`release-ci-hygiene.test.ts`); the action SHAs
 * (`workflow-action-pin.test.ts`). Steps shared with `check` are compared to
 * `check`'s parsed steps rather than restated.
 */

type Step = Record<string, unknown>;
type Job = Record<string, unknown> & { steps: Step[] };

const workflow = parse(readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf-8")) as {
  jobs: Record<string, Job>;
};

const JOB_ID = "perf-harness-smoke";
const SPEC = readFileSync(path.join(ROOT, "tests/perf/performance.spec.ts"), "utf-8");

function smokeJob(): Job {
  const job = workflow.jobs[JOB_ID];
  if (!job) {
    throw new Error(
      `.github/workflows/ci.yml has no \`${JOB_ID}\` job. Nothing in CI runs the perf ` +
        "harness again (#1825) — see tests/scripts/perf-harness-smoke-wiring.test.ts.",
    );
  }
  return job;
}

function checkStep(predicate: (s: Step) => boolean, label: string): Step {
  const step = workflow.jobs.check.steps.find(predicate);
  if (!step) throw new Error(`ci.yml: check has no ${label} step`);
  return step;
}

const usesStep = (prefix: string) =>
  checkStep((s) => typeof s.uses === "string" && s.uses.startsWith(prefix), prefix);

/** The block of `source` from `start` to the matching closing brace. */
function braceBlock(source: string, start: number): string {
  const open = source.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0) return source.slice(open, i + 1);
  }
  throw new Error("unbalanced braces");
}

describe("the perf-harness-smoke job (#1825, ADR-051)", () => {
  it("exists under that id, on ubuntu, with nothing that can skip or soften it", () => {
    const job = smokeJob();
    expect(Object.keys(job).sort()).toEqual(["runs-on", "steps", "timeout-minutes"]);
    expect(job["runs-on"]).toBe("ubuntu-latest");
    // About three times a measured run; GitHub's default is six hours.
    expect(job["timeout-minutes"]).toBe(30);
  });

  it("runs exactly these steps, in this order", () => {
    expect(smokeJob().steps).toEqual([
      usesStep("actions/checkout@"),
      usesStep("actions/setup-node@"),
      checkStep((s) => s.run === "npm ci --ignore-scripts", "npm ci"),
      {
        name: "Drop the unused Google Chrome apt source",
        run: checkStep((s) => s.name === "Drop the unused Google Chrome apt source", "apt source")
          .run,
      },
      checkStep((s) => s.name === "Install Playwright browsers", "Playwright install"),
      {
        name: "Perf harness smoke",
        run: "npm run perf:gate -- --reporter=list,json",
        env: {
          TANDEM_PERF_SMOKE: "1",
          PLAYWRIGHT_JSON_OUTPUT_FILE: "perf-smoke-report.json",
        },
      },
      {
        name: "Perf harness smoke ran",
        run: "node scripts/ci/perf-smoke-anchor.mjs perf-smoke-report.json",
      },
      {
        name: "Upload perf smoke report",
        uses: usesStep("actions/upload-artifact@").uses,
        if: "always()",
        with: {
          name: "perf-harness-smoke",
          path: "perf-smoke-report.json\ntests/perf/test-results/\n",
        },
      },
    ]);
  });

  it("runs the perf:gate script exactly as a person recording numbers does", () => {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf-8"));
    expect(pkg.scripts["perf:gate"]).toBe(
      "tsx scripts/perf-build.ts && playwright test --config=tests/perf/playwright.config.ts",
    );
  });

  it("keeps the perf config at zero retries", () => {
    const config = readFileSync(path.join(ROOT, "tests/perf/playwright.config.ts"), "utf-8");
    expect(config).toMatch(/^\s*retries: 0,$/m);
  });
});

describe("the spec's smoke switch weakens only the timing thresholds", () => {
  it("is read once, and needs both TANDEM_PERF_SMOKE=1 and CI=true", () => {
    expect(SPEC.match(/TANDEM_PERF_SMOKE/g)?.length).toBeGreaterThan(0);
    const reads = SPEC.match(/process\.env\.TANDEM_PERF_SMOKE/g) ?? [];
    expect(reads).toHaveLength(1);
    expect(SPEC).toContain(
      'const SMOKE = process.env.TANDEM_PERF_SMOKE === "1" && process.env.CI === "true";',
    );
  });

  it("is used only to label output and to skip assertThresholds", () => {
    // Every use of the identifier, with its line. A new use (a smaller seed
    // count, a skipped scroll check) arrives here red.
    const uses = SPEC.split("\n")
      // Comments and string literals are not uses; strip them before matching.
      .filter((line) =>
        /\bSMOKE\b/.test(
          line
            .replace(/`(?:[^`\\]|\\.)*`/g, "``")
            .replace(/'(?:[^'\\]|\\.)*'/g, "''")
            .replace(/"(?:[^"\\]|\\.)*"/g, '""')
            .replace(/\/\/.*$|^\s*\*.*$/, ""),
        ),
      )
      .map((line) => line.trim());
    expect(uses).toEqual([
      'const SMOKE = process.env.TANDEM_PERF_SMOKE === "1" && process.env.CI === "true";',
      'const verdict = SMOKE ? "SMOKE" : value <= threshold ? "PASS" : "FAIL";',
      "if (SMOKE) {",
      "SMOKE",
      "if (!SMOKE) assertThresholds(openMs, createMs, acceptMs, scroll.maxFrameGapMs);",
    ]);
    // The `if (SMOKE) {` block only prints and annotates.
    const banner = braceBlock(SPEC, SPEC.indexOf("if (SMOKE) {"));
    expect(banner.replace(/\s+/g, " ")).toBe(
      '{ console.log( " SMOKE MODE (#1825): thresholds NOT enforced; these numbers are not a gate result", ); test.info().annotations.push({ type: "perf-smoke", description: "thresholds not enforced" }); }',
    );
  });

  it("assertThresholds holds the four timing expects and nothing else", () => {
    const decl = SPEC.indexOf("function assertThresholds(");
    expect(decl).toBeGreaterThan(-1);
    const body = braceBlock(SPEC, SPEC.indexOf(")", decl));
    const expects = body.match(/\bexpect\(/g) ?? [];
    expect(expects).toHaveLength(4);
    for (const threshold of [
      "THRESHOLD_OPEN_MS",
      "THRESHOLD_ANNOTATION_MS",
      "THRESHOLD_FRAME_STALL_MS",
    ]) {
      expect(body).toContain(threshold);
    }
    // The integrity expects stay in the test body, outside the function.
    expect(body).not.toMatch(/scrollableStart|scrolledPx|frames|created|ambiguous/);
    expect(SPEC.match(/assertThresholds\(/g)).toHaveLength(2);
  });

  it("has no skip, fixme or only, which would leave the job green with nothing run", () => {
    expect(SPEC).not.toMatch(/\.(skip|fixme|only)\(/);
  });

  it("annotates with the type the anchor requires", () => {
    expect(SPEC).toContain(`type: "${SMOKE_ANNOTATION}"`);
  });
});

describe("the anchor (scripts/ci/perf-smoke-anchor.mjs)", () => {
  const smokeTest = { tests: [{ annotations: [{ type: "perf-smoke" }] }] };
  const report = (stats: Record<string, number>, specs = [smokeTest]) => ({
    stats,
    suites: [{ suites: [{ specs }] }],
  });
  const ok = { expected: 1, skipped: 0, unexpected: 0, flaky: 0 };

  it("accepts one passed test in smoke mode", () => {
    expect(evaluateReport(report(ok))).toEqual([]);
  });

  it("refuses a run where everything was skipped", () => {
    expect(evaluateReport(report({ ...ok, expected: 0, skipped: 1 }))).not.toEqual([]);
  });

  it("refuses a failed or flaky run", () => {
    expect(evaluateReport(report({ ...ok, expected: 0, unexpected: 1 }))).not.toEqual([]);
    expect(evaluateReport(report({ ...ok, flaky: 1 }))).not.toEqual([]);
  });

  it("refuses a run that was not in smoke mode", () => {
    expect(evaluateReport(report(ok, [{ tests: [{ annotations: [] }] }]))).not.toEqual([]);
  });

  it("refuses a report with no stats", () => {
    expect(evaluateReport({})).not.toEqual([]);
  });
});
