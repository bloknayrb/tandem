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

type Step = {
  name?: string;
  uses?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
  run?: string;
  if?: unknown;
  "continue-on-error"?: unknown;
};
type Job = {
  if?: unknown;
  "runs-on"?: unknown;
  "timeout-minutes"?: unknown;
  "continue-on-error"?: unknown;
  name?: unknown;
  strategy?: {
    matrix?: {
      os?: string[];
      include?: { platform: string; args: string; "node-target": string }[];
    };
  };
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

describe("the release's Mac machines", () => {
  const load = (file: string) =>
    parse(readFileSync(path.join(ROOT, ".github/workflows", file), "utf8")) as {
      jobs: Record<string, Job>;
    };
  const build = load("tauri-release.yml").jobs["build-tauri"];
  const INTEL = "macos-26-intel";

  it("builds the Intel app on an Intel Mac and keeps both legs named macos-latest", () => {
    // The Apple signing and checking steps key on `matrix.platform`, so moving
    // the leg by renaming its platform would ship it unsigned and green.
    expect(build["runs-on"]).toBe(
      `\${{ matrix.node-target == 'x86_64-apple-darwin' && '${INTEL}' || matrix.platform }}`,
    );
    const legs = build.strategy?.matrix?.include?.filter((l) => l["node-target"].includes("apple"));
    expect(legs?.map((l) => [l.platform, l["node-target"], l.args])).toEqual([
      ["macos-latest", "aarch64-apple-darwin", "--target aarch64-apple-darwin"],
      ["macos-latest", "x86_64-apple-darwin", "--target x86_64-apple-darwin"],
    ]);
    expect(build["timeout-minutes"], "a frozen machine would hold the release").toBe(150);
  });

  it("a pull request that changes the build tries it on the same machine", () => {
    const trial = load("release-trial.yml").jobs["intel-mac"];
    expect(trial["runs-on"]).toBe(INTEL);
    expect(trial.if).toBeUndefined();
    expect(trial["continue-on-error"]).toBeUndefined();

    // Every step before the build that is not Apple signing, as the release has
    // it. A step added there must be added to the trial, or named here.
    const NOT_IN_TRIAL = [
      "Validate updater signing key",
      "Validate Apple signing material",
      "Decode App Store Connect API key",
    ];
    // Anything but these exact conditions counts as reaching the Intel leg.
    const OTHER_LEGS = ["matrix.platform == 'windows-latest'", "matrix.platform == 'ubuntu-22.04'"];
    // The release adds Rust targets because its machine can be the other kind.
    const inputs = (s: Step) => ({ ...s.with, targets: undefined });
    const isBuild = (s: Step) => s.uses?.startsWith("tauri-apps/tauri-action@") ?? false;
    const prep = build.steps
      .slice(0, build.steps.findIndex(isBuild))
      .filter((s) => s.name && !NOT_IN_TRIAL.includes(s.name))
      .filter((s) => !OTHER_LEGS.includes(String(s.if)));
    const forIntel = (run?: string) =>
      run?.replaceAll("${{ matrix.node-target }}", "x86_64-apple-darwin");
    const at = trial.steps.findIndex((s) => s.name === "Build the app and its disk image");
    expect(at).toBeGreaterThan(0);
    const trialPrep = trial.steps.slice(0, at).filter((s) => s.name);
    expect(trialPrep.map((s) => [s.name, s.uses, s.run, s.env, inputs(s)])).toEqual(
      prep.map((s) => [s.name, s.uses, forIntel(s.run), s.env, inputs(s)]),
    );

    expect(trial.steps[at].run).toContain(
      "npx --no-install tauri build --target x86_64-apple-darwin\n",
    );
    const check = trial.steps.at(-1)?.run;
    expect(check).toContain('app="$RUNNER_TEMP/Trial.app"');
    expect(check).toContain('--entry="$app/Contents/Resources/dist/server/index.js"');
  });

  it("both Mac legs of the release start the signed app's own server", () => {
    const smoke = build.steps.filter((s) => s.name === "Smoke-test bundled sidecar (macOS)");
    expect(smoke).toHaveLength(1);
    expect(smoke[0].if).toBe("matrix.platform == 'macos-latest'");
    expect(smoke[0]["continue-on-error"]).toBeUndefined();
    expect(smoke[0].run).toContain("src-tauri/target/$TARGET/release/bundle/macos/");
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
