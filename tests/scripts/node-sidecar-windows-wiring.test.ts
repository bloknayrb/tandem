import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * #2508 — `node-sidecar-windows` (#2507) is the only thing that runs the
 * release build's "Download Node.js sidecar" step on Windows before a tag. The
 * v0.32.0 tag build failed exactly there (#2500), and nothing had run it first.
 *
 * The job is advisory: it downloads from nodejs.org, and an outage must not
 * block a merge. This is the ADR-051 half: the job does the work, and this test
 * — inside `check`, which IS required — pins its shape and its parity with the
 * release leg, so an `if:`, a `continue-on-error`, an `|| true`, a different
 * runner image or a command that drifts from the release's turns `check` red.
 *
 * **What this does not do:** it pins the job's SHAPE and its PARITY with the
 * release command, not its RESULT. A red run of the job still blocks nobody.
 */

type Step = {
  name?: string;
  uses?: string;
  run?: string;
  shell?: unknown;
  if?: unknown;
  "continue-on-error"?: unknown;
};
type Defaults = { run?: { shell?: unknown } };
type Job = {
  "runs-on"?: unknown;
  if?: unknown;
  needs?: unknown;
  "continue-on-error"?: unknown;
  defaults?: Defaults;
  strategy?: { matrix?: { include?: Record<string, unknown>[] } };
  steps: Step[];
};
type Workflow = { jobs: Record<string, Job> };

function load(file: string): Workflow {
  return parse(readFileSync(path.join(ROOT, ".github/workflows", file), "utf-8")) as Workflow;
}

const ci = load("ci.yml");
const release = load("tauri-release.yml");

const WINDOWS_TRIPLE = "x86_64-pc-windows-msvc";
const RELEASE_STEP = "Download Node.js sidecar";
const MATRIX_TARGET = "${{ matrix.node-target }}";

function windowsJob(): Job {
  const job = ci.jobs["node-sidecar-windows"];
  if (!job) {
    throw new Error(
      ".github/workflows/ci.yml: the `node-sidecar-windows` job is gone. It is the only " +
        "pre-tag run of the release's Windows sidecar download (#2500); without it a " +
        "runner-image change breaks the next tag build unnoticed.",
    );
  }
  return job;
}

/** The release job that downloads the sidecar, and its Windows matrix leg. */
function releaseLeg(): { job: Job; entry: Record<string, unknown>; step: Step } {
  for (const job of Object.values(release.jobs)) {
    const step = (job.steps ?? []).find((s) => s.name === RELEASE_STEP);
    if (!step) continue;
    const entry = (job.strategy?.matrix?.include ?? []).find(
      (e) => e["node-target"] === WINDOWS_TRIPLE,
    );
    if (!entry) throw new Error(`tauri-release.yml: no matrix entry for ${WINDOWS_TRIPLE}`);
    return { job, entry, step };
  }
  throw new Error(`tauri-release.yml: no step named "${RELEASE_STEP}"`);
}

/** The release command as the Windows leg runs it, derived rather than hardcoded. */
function releaseCommand(): string {
  const { entry, step } = releaseLeg();
  const run = step.run?.trim() ?? "";
  expect(run, "the release step no longer reads the matrix node-target").toContain(MATRIX_TARGET);
  return run.replace(MATRIX_TARGET, String(entry["node-target"]));
}

const VERSION_COMMAND = `src-tauri/binaries/node-sidecar-${WINDOWS_TRIPLE}.exe --version`;

function stepIndex(job: Job, command: string): number {
  return job.steps.findIndex((s) => typeof s.run === "string" && s.run.trim() === command);
}

describe("the Windows sidecar download runs before a tag (#2500, #2508)", () => {
  it("runs on the release leg's own runner image", () => {
    const job = windowsJob();
    expect(job["runs-on"]).toBe("windows-latest");
    expect(job["runs-on"]).toBe(releaseLeg().entry.platform);
  });

  it("runs the release's download command, by exact equality", () => {
    const job = windowsJob();
    const command = releaseCommand();
    expect(command).toBe(`node scripts/download-node-sidecar.mjs --target ${WINDOWS_TRIPLE}`);
    expect(
      stepIndex(job, command),
      "ci.yml's download step no longer equals the release command",
    ).toBeGreaterThanOrEqual(0);
  });

  it("starts the unpacked sidecar after downloading it", () => {
    const job = windowsJob();
    const download = stepIndex(job, releaseCommand());
    const version = stepIndex(job, VERSION_COMMAND);
    expect(version, `no step runs exactly \`${VERSION_COMMAND}\``).toBeGreaterThanOrEqual(0);
    expect(version).toBeGreaterThan(download);
  });

  it("checks out the repo before downloading", () => {
    const job = windowsJob();
    const checkout = job.steps.findIndex((s) => (s.uses ?? "").startsWith("actions/checkout@"));
    expect(checkout).toBeGreaterThanOrEqual(0);
    expect(checkout).toBeLessThan(stepIndex(job, releaseCommand()));
  });

  it("is unconditional and blocking within its own job", () => {
    // ADR-051 rule 4 — assert the parsed field is absent, never `?? default`.
    // A `needs:` on a job that can fail or skip would silently skip this one.
    const job = windowsJob();
    expect(job.if).toBeUndefined();
    expect(job["continue-on-error"]).toBeUndefined();
    expect(job.needs).toBeUndefined();
    // Workflow-level `defaults` is owned by windows-acl-proof-wiring.test.ts
    // (ADR-051 rule 5); not re-asserted here.
    expect(job.defaults?.run?.shell).toBeUndefined();
    for (const command of [releaseCommand(), VERSION_COMMAND]) {
      const step = job.steps[stepIndex(job, command)];
      expect(step?.if, command).toBeUndefined();
      expect(step?.["continue-on-error"], command).toBeUndefined();
    }
    // The release runs its download under the runner's default shell, so the
    // guard is faithful only while this step does too.
    expect(job.steps[stepIndex(job, releaseCommand())]?.shell).toBeUndefined();
  });

  it("names what failed when the Windows unpack cannot find tar.exe", () => {
    // The script runs its download at top level, so it cannot be imported to
    // drive this; pin the source instead. A missing tar.exe used to be reported
    // as download corruption because the check sat inside the catch's `try`.
    const source = readFileSync(path.join(ROOT, "scripts/download-node-sidecar.mjs"), "utf-8");
    const body = source.slice(source.indexOf("function extractZip("));
    const check = body.indexOf("if (!existsSync(systemTar))");
    expect(check, "extractZip no longer checks for tar.exe").toBeGreaterThan(0);
    expect(check).toBeLessThan(body.indexOf("try {"));
    expect(body).toContain("tar.exe not found at ${systemTar}");
  });
});
