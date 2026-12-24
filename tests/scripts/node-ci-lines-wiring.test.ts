import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { DEFAULT_NODE_VERSION } from "../../scripts/node-sidecar-version.mjs";
import { SYSTEM_NODE_MIN_VERSION } from "../../src/server/integrations/system-node-version";

/**
 * Which Node each CI job runs (#2742, ADR-059).
 *
 * Tandem ships on two: the desktop app's bundled Node, and whatever an npm
 * user has, from `engines.node` up (`SYSTEM_NODE_MIN_VERSION`, pinned to it by
 * `tests/server/integrations/system-node.test.ts`). CI tests the first
 * everywhere, plus the second's floor in two places. The bundled Node rotates every year, so without
 * this a rotation could move the pin and leave the suite on the old line, or
 * drop the old line that npm users are still promised.
 */

const WORKFLOWS = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../.github/workflows",
);
type Step = Record<string, unknown> & { with?: Record<string, unknown> };
type Job = Record<string, unknown> & { steps?: Step[] };

function jobsOf(file: string): Record<string, Job> {
  const doc = parse(readFileSync(path.join(WORKFLOWS, file), "utf-8")) as {
    jobs: Record<string, Job>;
  };
  return doc.jobs;
}

/** Every `setup-node` version a job asks for, in step order. */
function nodeVersions(job: Job): string[] {
  return (job.steps ?? [])
    .filter((s) => String(s.uses ?? "").startsWith("actions/setup-node@"))
    .map((s) => String(s.with?.["node-version"]));
}

const bundledMajor = DEFAULT_NODE_VERSION.split(".")[0] as string;
const floor = SYSTEM_NODE_MIN_VERSION;

/** Every job that does not run on the bundled major alone, and why. */
const EXCEPTIONS: Record<string, string[]> = {
  // The npm floor's line: the one whole-suite run left on it, and the job that
  // merges its two halves.
  "ci.yml/coverage-shard": [floor.split(".")[0] as string],
  "ci.yml/coverage": [floor.split(".")[0] as string],
  // The bundled major, then the exact floor for the built bundles (below).
  "ci.yml/check-static": [bundledMajor, floor],
  // npm Trusted Publishing: the line npm's own example uses.
  "publish.yml/publish": ["24"],
  // Runs the review tool, not Tandem. A PR that edits this workflow cannot be
  // reviewed by it, so it moves in a PR of its own, before 22 ends (#2797).
  "claude-code-review.yml/review": ["22"],
};

describe("CI runs the Node versions Tandem ships on", () => {
  it("every workflow job runs the bundled major, except the listed ones", () => {
    const actual: Record<string, string[]> = {};
    for (const file of readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f))) {
      for (const [name, job] of Object.entries(jobsOf(file))) {
        const versions = nodeVersions(job);
        if (versions.length > 0) actual[`${file}/${name}`] = versions;
      }
    }
    expect(Object.keys(actual)).toEqual(
      expect.arrayContaining([
        ...Object.keys(EXCEPTIONS),
        "ci.yml/check-unit",
        "ci.yml/check-e2e",
        "ci.yml/vitest-windows-shard",
        "tauri-release.yml/build-tauri",
      ]),
    );
    for (const [job, versions] of Object.entries(actual)) {
      expect(versions, job).toEqual(EXCEPTIONS[job] ?? [bundledMajor]);
    }
  });

  it("check-static ends by starting the built bundles on exactly the engines floor", () => {
    // Whole steps, so an `if:`, a `continue-on-error` or an `env` fails here.
    const [setup, run] = (jobsOf("ci.yml")["check-static"]?.steps ?? []).slice(-2);
    expect(setup).toEqual({
      name: "Set up the oldest supported Node",
      uses: expect.stringMatching(/^actions\/setup-node@[0-9a-f]{40}$/),
      with: { "node-version": floor },
    });
    expect(run).toEqual({
      name: "The npm bundles run on the oldest supported Node",
      run: [
        "node scripts/ci/ownership-bundle-probe.mjs --expect on",
        "node scripts/ci/stdio-smoke.mjs",
        "node scripts/ci/monitor-smoke.mjs",
        "",
      ].join("\n"),
      "timeout-minutes": 4,
    });
  });

  it("the server starts on the bundled Node on an Intel and an Apple silicon Mac", () => {
    const { steps = [], ...job } = jobsOf("ci.yml")["node-sidecar-macos"] ?? {};
    expect(job).toEqual({
      // Mac machines are scarce, so not on pull requests (see `macos-arm64`).
      if: "github.event_name == 'push' || github.event_name == 'workflow_dispatch'",
      strategy: {
        "fail-fast": false,
        matrix: {
          include: [
            { os: "macos-15-intel", triple: "x86_64-apple-darwin" },
            { os: "macos-latest", triple: "aarch64-apple-darwin" },
          ],
        },
      },
      "runs-on": "${{ matrix.os }}",
      "timeout-minutes": 20,
    });
    // Whole steps again: the downloaded binary runs the probe, and the probe
    // starts the server with the Node it is running on.
    expect(steps.slice(-2)).toEqual([
      {
        name: "Download the bundled Node as the release build does",
        run: "node scripts/download-node-sidecar.mjs --target ${{ matrix.triple }}",
      },
      {
        name: "The server runs on the bundled Node",
        run: "src-tauri/binaries/node-sidecar-${{ matrix.triple }} scripts/ci/ownership-bundle-probe.mjs --expect on",
      },
    ]);
  });
});
