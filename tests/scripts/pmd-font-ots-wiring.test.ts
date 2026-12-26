/**
 * ADR-063 rule 5 says CI fails a rebuilt font face that a pinned OTS rejects.
 * The two steps that do it live in `check-static`, which `check` judges (a
 * required check), so this pins them there (the ADR-051 pattern): present,
 * in order after `setup-python`, unconditional, never allowed to fail, and
 * installing OTS only by hash. The check that the vendored HarfBuzz subsetter
 * is its pinned tarball's file is held the same way. Steps are found by their
 * `run`, not their name.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const ROOT = path.resolve(import.meta.dirname, "../..");

type Step = {
  uses?: string;
  run?: string;
  if?: unknown;
  "continue-on-error"?: unknown;
  shell?: unknown;
};
type Job = { if?: unknown; "continue-on-error"?: unknown; steps: Step[] };

const workflow = parse(readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf-8")) as {
  jobs: Record<string, Job>;
};
const job = workflow.jobs["check-static"];
const INSTALL =
  'python -m pip install --no-deps --only-binary=":all:" --require-hashes -r scripts/pmd-fonts/ots-requirements.txt';
const RUN = "npx tsx scripts/pmd-font-ots.ts python";
const PIN = "node scripts/pmd-fonts/check-harfbuzz-pin.mjs";

describe("the OTS font check in check-static", () => {
  const index = (run: string) => job.steps.findIndex((s) => s.run?.trim() === run);

  it("installs OTS by hash, then runs the check, after setup-python", () => {
    const python = job.steps.findIndex((s) => s.uses?.startsWith("actions/setup-python@"));
    expect(python).toBeGreaterThanOrEqual(0);
    expect(index(INSTALL)).toBeGreaterThan(python);
    expect(index(RUN)).toBeGreaterThan(index(INSTALL));
    expect(index(PIN)).toBeGreaterThanOrEqual(0);
  });

  it("neither step nor the job can pass without running", () => {
    expect(job.if).toBeUndefined();
    expect(job["continue-on-error"]).toBeUndefined();
    for (const run of [INSTALL, RUN, PIN]) {
      const step = job.steps[index(run)];
      expect(step.if).toBeUndefined();
      expect(step["continue-on-error"]).toBeUndefined();
      expect(step.shell).toBeUndefined();
    }
  });

  it("is judged by the required `check` job", () => {
    const check = workflow.jobs.check as unknown as { needs?: string[] | string };
    expect([check.needs ?? []].flat()).toContain("check-static");
  });

  it("pins exactly one OTS wheel by hash", () => {
    const req = readFileSync(path.join(ROOT, "scripts/pmd-fonts/ots-requirements.txt"), "utf-8");
    const lines = req.split("\n").filter((l) => l.trim() && !l.trim().startsWith("#"));
    expect(lines[0]).toMatch(/^opentype-sanitizer==\d+\.\d+\.\d+ \\$/);
    expect(lines.filter((l) => /--hash=sha256:[0-9a-f]{64}/.test(l))).toHaveLength(1);
    expect(lines).toHaveLength(2);
  });
});
