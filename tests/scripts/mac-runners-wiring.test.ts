import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * Which Macs CI uses, and which runs a newer push may cancel.
 *
 * GitHub often had no Apple silicon Mac free in December 2026, and the required
 * `rust-test (macos-latest)` check was then cancelled after 15 minutes. The PR
 * legs moved to Intel Macs, by mapping `runs-on` alone: changing `matrix.os`
 * would rename the check, and branch protection would wait for a name that
 * never reports.
 */

type Step = { name?: string; run?: string; if?: unknown; "continue-on-error"?: unknown };
type Job = {
  if?: unknown;
  "runs-on"?: unknown;
  "timeout-minutes"?: unknown;
  "continue-on-error"?: unknown;
  name?: unknown;
  strategy?: { matrix?: { os?: string[] } };
  steps: Step[];
};
const ci = parse(readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf8")) as {
  concurrency?: unknown;
  jobs: Record<string, Job>;
};

describe("CI's Mac machines", () => {
  it.each(["rust-test", "reaper-build"])(
    "%s keeps its macos-latest name and runs on an Intel Mac",
    (id) => {
      const job = ci.jobs[id];
      expect(job.name, "a `name` would rename the required check").toBeUndefined();
      expect(job.strategy?.matrix?.os).toEqual(["ubuntu-latest", "macos-latest", "windows-latest"]);
      expect(job["runs-on"]).toBe(
        "${{ matrix.os == 'macos-latest' && 'macos-15-intel' || matrix.os }}",
      );
    },
  );

  it("Apple silicon still runs both crates' tests on every push to master", () => {
    const job = ci.jobs["macos-arm64"];
    expect(job, "nothing tests Apple silicon before a release").toBeDefined();
    expect(job["runs-on"]).toBe("macos-latest");
    expect(job.if).toBe("github.event_name == 'push' || github.event_name == 'workflow_dispatch'");
    expect(job["timeout-minutes"], "a hung test would hold a scarce machine for hours").toBe(45);
    expect(job["continue-on-error"]).toBeUndefined();
    for (const run of [
      "cargo test --manifest-path src-tauri/Cargo.toml",
      "cargo test --manifest-path reaper/Cargo.toml",
    ]) {
      const step = job.steps.find((s) => s.run === run);
      expect(step, run).toBeDefined();
      expect(step?.if).toBeUndefined();
      expect(step?.["continue-on-error"]).toBeUndefined();
    }
  });

  it("the Apple silicon job makes the same resource stubs as rust-test", () => {
    // It never runs on a PR, so a resource added to one list alone would pass
    // every check and then break this job on master.
    const stubs = (id: string) =>
      ci.jobs[id].steps.find((s) => s.name === "Create stubs for tauri_build resource checks")?.run;
    expect(stubs("rust-test")).toContain("touch");
    expect(stubs("macos-arm64")).toBe(stubs("rust-test"));
  });
});

describe("cancelling outdated runs", () => {
  it("cancels only an older run of the same pull request", () => {
    // A group shared by pushes to master would let GitHub drop a queued master
    // run even with cancel-in-progress false, so those are keyed by run id.
    expect(ci.concurrency).toEqual({
      group: "ci-${{ github.event_name }}-${{ github.event.pull_request.number || github.run_id }}",
      "cancel-in-progress": "${{ github.event_name == 'pull_request' }}",
    });
  });
});
