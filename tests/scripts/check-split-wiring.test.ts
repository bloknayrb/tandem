import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * The jobs CI splits into parts, and the job that answers for each split.
 *
 * Branch protection requires `check` and `coverage` by name and counts a SKIPPED
 * check as a pass. A job whose `needs` failed is skipped by default, so without
 * `if: always()` and a test of every part's result, a failed part would turn the
 * required check green. This file owns that shape; what each part runs is owned by
 * the wiring test of the gate it holds (ADR-051 rule 5).
 *
 * `check` runs this file itself, as a step. Everything else here runs in
 * `check-unit`, which blocks a merge only through the lines pinned below.
 */

type Step = Record<string, unknown> & { name?: string; run?: string; uses?: string };
type Job = Record<string, unknown> & { steps: Step[] };

const { jobs } = parse(readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf-8")) as {
  jobs: Record<string, Job>;
};

const LIVE = "${{ !cancelled() }}";
const BASH_GATE = (parts: number) =>
  `test "$RESULTS" = "${Array(parts).fill("success").join(" ")}"`;

const SPLITS = [
  {
    gate: "check",
    needs: ["check-static", "check-unit", "check-e2e"],
    run: BASH_GATE(3),
  },
  { gate: "coverage", needs: ["coverage-shard"], run: BASH_GATE(1) },
  { gate: "vitest-windows", needs: ["vitest-windows-shard"], run: BASH_GATE(1) },
];

const SHARDS: Record<string, number> = {
  "check-unit": 2,
  "check-e2e": 3,
  "coverage-shard": 2,
  "vitest-windows-shard": 2,
};

describe.each(SPLITS)("$gate answers for every part of its split", ({ gate, needs, run }) => {
  const job = jobs[gate];

  it("always runs, and first fails unless every part succeeded", () => {
    expect(job.needs).toEqual(needs);
    // `!cancelled()` would skip it on a cancelled run, and skipped is a pass.
    expect(job.if).toBe("always()");
    expect(job["continue-on-error"]).toBeUndefined();
    expect(job.strategy).toBeUndefined();
    expect(job.name, "a `name` renames the required check").toBeUndefined();
    expect(job.steps[0]).toEqual({
      name: "Every part succeeded",
      env: { RESULTS: "${{ join(needs.*.result, ' ') }}" },
      run,
    });
  });

  it("has no step that can hide its own failure", () => {
    for (const step of job.steps.slice(1)) {
      const label = String(step.name ?? step.run ?? step.uses);
      expect(step["continue-on-error"], label).toBeUndefined();
      expect(step.shell, label).toBeUndefined();
      const upload = step.uses?.startsWith("actions/upload-artifact@");
      expect(step.if, label).toBe(upload ? "always()" : LIVE);
    }
  });

  it.each(needs)("%s cannot be skipped, softened or left out", (part) => {
    const job = jobs[part];
    expect(job, `no ${part} job`).toBeDefined();
    expect(Object.keys(job).sort()).toEqual(
      [...(part in SHARDS ? ["strategy"] : []), "runs-on", "steps", "timeout-minutes"].sort(),
    );
    for (const step of job.steps) {
      const label = String(step.name ?? step.run ?? step.uses);
      expect(step["continue-on-error"], label).toBeUndefined();
      // A step that does the work has no `if`: a false one skips it, and the job
      // passes. Only an anchor or an upload, which run after a failure, has one.
      const after =
        step.uses?.startsWith("actions/upload-artifact@") || /-anchor\.mjs /.test(step.run ?? "");
      if (!after) expect(step.if, label).toBeUndefined();
    }
  });
});

describe("the shards", () => {
  it("every job named as a part of a split is needed by its gate", () => {
    const parts = Object.keys(jobs).filter((id) => /^check-|-shard$/.test(id));
    expect(parts.sort()).toEqual(SPLITS.flatMap((s) => s.needs).sort());
  });

  it.each(Object.entries(SHARDS))("%s runs %i shards, and says so everywhere", (id, count) => {
    const job = jobs[id];
    expect(job.strategy).toEqual({
      // One red shard must not cancel the others and hide their failures.
      "fail-fast": false,
      matrix: { shard: Array.from({ length: count }, (_, i) => i + 1) },
    });
    // `/2` in a three-shard matrix would run a third of nothing.
    const flags = job.steps.flatMap((s) => (s.run ?? "").match(/--shard=.*?\/\S+/g) ?? []);
    expect(flags.length).toBeGreaterThan(0);
    for (const flag of flags) expect(flag).toBe(`--shard=\${{ matrix.shard }}/${count}`);
  });

  it("the E2E and coverage shards run exactly these commands", () => {
    const runs = (id: string) => jobs[id].steps.map((s) => s.run);
    const e2e = jobs["check-e2e"].steps.find((s) => s.name === "E2E tests");
    expect(e2e).toEqual({
      name: "E2E tests",
      run: "npm run test:e2e -- --shard=${{ matrix.shard }}/3 --reporter=dot,json",
      env: { PLAYWRIGHT_JSON_OUTPUT_FILE: "e2e-report-${{ matrix.shard }}.json" },
    });
    expect(jobs["check-e2e"].steps).toContainEqual({
      name: "Every listed E2E test actually ran",
      if: "${{ !cancelled() }}",
      run: "node scripts/ci/e2e-shard-anchor.mjs e2e-report-${{ matrix.shard }}.json --shard=${{ matrix.shard }}/3",
    });
    expect(runs("coverage-shard")).toContain(
      "npm run test:coverage -- --shard=${{ matrix.shard }}/2 --reporter=default --reporter=blob --outputFile.blob=coverage-blobs/blob-${{ matrix.shard }}.json",
    );
  });
});

describe("the gates read every shard's report", () => {
  const steps = (id: string) => jobs[id].steps.filter((s) => s.run?.startsWith("node "));
  const anchor =
    "node scripts/ci/vitest-file-anchor.mjs shard-reports/vitest-report-1.json shard-reports/vitest-report-2.json";

  it("in check, with this file run as a step of its own", () => {
    expect(jobs.check.steps).toContainEqual({
      name: "The parts are still wired to this job",
      if: LIVE,
      run: "npx vitest run tests/scripts/check-split-wiring.test.ts",
    });
    expect(steps("check").map((s) => s.run)).toEqual([
      anchor,
      // Pinned whole by ownership-flag-on-wiring.test.ts.
      expect.stringContaining("ownership-flag-on-runner.mjs"),
      "node scripts/ci/e2e-shard-anchor.mjs shard-reports/e2e-report-1.json shard-reports/e2e-report-2.json shard-reports/e2e-report-3.json",
    ]);
  });

  it.each([
    ["check", "{vitest,e2e}-report-?", "shard-reports"],
    ["coverage", "coverage-blob-?", "coverage-blobs"],
  ])("%s downloads its own shards' reports and no one else's", (gate, pattern, dir) => {
    const downloads = jobs[gate].steps.filter((s) =>
      s.uses?.startsWith("actions/download-artifact@"),
    );
    expect(downloads.map((s) => s.with)).toEqual([{ pattern, path: dir, "merge-multiple": true }]);
  });
});
