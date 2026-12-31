import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const WORKFLOW_DIR = path.join(ROOT, ".github/workflows");

/**
 * ADR-051 wiring tests for the release/CI hygiene fixes in wave 7 (#1832,
 * #1830, #1748).
 *
 * Why here rather than in the workflows themselves: `tauri-release.yml` runs on
 * `push: tags: ["v*"]` and `publish.yml` on a published release, so **no
 * PR-time check reads either file**. A step deleted, disarmed with `|| true`,
 * given `continue-on-error: true`, or fenced behind an `if:` that stops
 * matching leaves every required check green with the guarantee gone. `check`
 * IS a required status check on `master`, so an assertion in here is what makes
 * these edits hold.
 *
 * ADR-051 rules followed: parse the YAML rather than substring-matching the
 * file (a comment is absent from the parse tree, so a marker must live inside a
 * `run` body to be findable); throw rather than return a sentinel when a
 * subject is missing; pin SETS and COUNTS rather than validating whichever
 * members happen to be present; pin bodies by exact equality rather than by
 * regex, because `toContain`/`/…/` are satisfied by `… || true` and by a
 * commented-out flag.
 */

type Step = {
  name?: string;
  run?: string;
  uses?: string;
  env?: Record<string, string>;
  with?: Record<string, string>;
  if?: unknown;
  "continue-on-error"?: unknown;
};

type Job = {
  steps?: Step[];
  "continue-on-error"?: unknown;
  needs?: unknown;
  if?: unknown;
  environment?: unknown;
  permissions?: unknown;
};

/** The env every release gate that reads the draft's assets runs with. */
const RELEASE_ASSET_ENV = {
  GH_TOKEN: "${{ github.token }}",
  GH_REPO: "${{ github.repository }}",
  RELEASE_ID: "${{ needs.create-release.outputs.release_id }}",
};

type Workflow = {
  jobs?: Record<string, Job>;
};

function workflowFiles(): string[] {
  const files = readdirSync(WORKFLOW_DIR)
    .filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))
    .sort();
  if (files.length === 0) {
    throw new Error(`no workflow files under ${WORKFLOW_DIR}`);
  }
  return files;
}

function loadWorkflow(file: string): Workflow {
  return parse(readFileSync(path.join(WORKFLOW_DIR, file), "utf8")) as Workflow;
}

/** Every step in every job of one workflow, tagged with where it came from. */
function stepsOf(file: string): { file: string; job: string; step: Step }[] {
  const workflow = loadWorkflow(file);
  const out: { file: string; job: string; step: Step }[] = [];
  for (const [job, body] of Object.entries(workflow.jobs ?? {})) {
    for (const step of body?.steps ?? []) {
      out.push({ file, job, step });
    }
  }
  return out;
}

function allSteps(): { file: string; job: string; step: Step }[] {
  return workflowFiles().flatMap(stepsOf);
}

function jobOf(file: string, name: string): Job {
  const job = loadWorkflow(file).jobs?.[name];
  if (!job) throw new Error(`${file} has no job \`${name}\``);
  return job;
}

/**
 * Locate a step by a marker inside its own `run` body. Throws on zero or more
 * than one — an assertion that silently passes when its subject is deleted is
 * the likeliest reversion.
 */
function stepByMarker(job: Job, marker: string): { index: number; step: Step } {
  const steps = job.steps ?? [];
  const hits = steps
    .map((step, index) => ({ index, step }))
    .filter(({ step }) => step.run?.includes(marker));
  if (hits.length !== 1) {
    throw new Error(`expected exactly 1 step carrying \`${marker}\`, found ${hits.length}`);
  }
  return hits[0] as { index: number; step: Step };
}

/**
 * #1832 — `npm ci` runs a dependency tree's install scripts in jobs that later
 * log into Azure and sign Windows binaries, or mint an npm provenance
 * attestation. `--ignore-scripts` closes the install-time entrypoint.
 *
 * The exact-equality pin is deliberate and is the rule
 * `typecheck-tests-wiring.test.ts:134-138` states: a regex like
 * `/\bnpm ci\b[^\n]*--ignore-scripts/` is satisfied by
 * `npm ci --ignore-scripts || true` and by `npm ci # --ignore-scripts`, so
 * equality subsumes the whole exit-code-masking family in one assertion. The
 * count pin is what stops all but one being deleted, and what makes a new
 * site arrive red rather than silently unflagged. (#1345 retired
 * tauri-webdriver.yml, which held one; `vitest-windows`, #2397, added a
 * seventh, and deleting the `ownership-flag-on` job after the ownership
 * flip, #2358, took one away; `perf-harness-smoke`, #1825, added one back. Splitting `check`,
 * `coverage` and `vitest-windows` into shards added four, release-trial.yml two,
 * `node-sidecar-macos`, #2742, one, `pmd-fidelity` one, and `pmd-edit-6b` one.)
 */
describe("#1832 npm ci runs no dependency lifecycle scripts", () => {
  const EXPECTED = "npm ci --ignore-scripts";
  const EXPECTED_SITES = 16;

  function installSteps() {
    return allSteps().filter(({ step }) => step.run?.includes("npm ci"));
  }

  it(`has exactly ${EXPECTED_SITES} npm ci sites across the workflows`, () => {
    const sites = installSteps().map(({ file, job }) => `${file}:${job}`);
    expect(
      sites.length,
      `expected ${EXPECTED_SITES} \`npm ci\` steps, found ${sites.length}: ${sites.join(", ")}`,
    ).toBe(EXPECTED_SITES);
  });

  it("carries --ignore-scripts at every site, with nothing appended", () => {
    const sites = installSteps();
    expect(sites.length).toBeGreaterThan(0);
    for (const { file, job, step } of sites) {
      expect(step.run?.trim(), `${file}:${job} \`npm ci\` step`).toBe(EXPECTED);
    }
  });
});

/**
 * #1830 — nothing verified the updater `.sig` against `tauri.conf.json`'s
 * pubkey, so a private key that no longer matches ships green and breaks the
 * update on every installed copy.
 *
 * The step first executes at the next `v*` tag, so this wiring test is the only
 * thing that can hold it. Finding the step by a marker inside its own `run`
 * body is deliberate: a YAML comment is absent from the parse tree, so a marker
 * on the `name:` line would be invisible here. Same shape as
 * `release-signing-gates.test.ts`'s APPLE_GATE_RUN.
 */
describe("#1830 updater signatures are verified before a release is published", () => {
  const FILE = "tauri-release.yml";
  const JOB = "verify-release-manifest";
  const MARKER = "# gate:updater-sig";
  const RUN = `${MARKER}\nnode scripts/ci/verify-updater-signatures.mjs\n`;

  it("runs the verifier with the exact body and env it needs", () => {
    const { step } = stepByMarker(jobOf(FILE, JOB), MARKER);
    // Exact equality including the marker line: `toContain` is satisfied by
    // `node … || true` and by a commented-out invocation.
    expect(step.run).toBe(RUN);
    expect(step.env).toEqual(RELEASE_ASSET_ENV);
  });

  it("cannot be disarmed at the step level", () => {
    const { step } = stepByMarker(jobOf(FILE, JOB), MARKER);
    // Parsed fields, never substrings of the run line (ADR-051 rule 2), and no
    // `?? false` default (rule 4) — absent is the state being asserted.
    expect(step.if).toBeUndefined();
    expect(step["continue-on-error"]).toBeUndefined();
  });

  it("cannot be disarmed at the job level", () => {
    // One line, because a single `continue-on-error: true` here greens both the
    // existing shape gate and this signature gate at once, in a workflow no
    // required check reads. Precedent: typecheck-tests-wiring.test.ts:145-148.
    expect(jobOf(FILE, JOB)["continue-on-error"]).toBeUndefined();
  });

  it("checks out the repo first, or the script cannot read tauri.conf.json", () => {
    const job = jobOf(FILE, JOB);
    const { index } = stepByMarker(job, MARKER);
    const checkout = (job.steps ?? []).findIndex((s) => s.uses?.startsWith("actions/checkout@"));
    if (checkout === -1) throw new Error(`${FILE}:${JOB} has no checkout step`);
    expect(checkout).toBeLessThan(index);
  });
});

/**
 * #1748 items 1 and 2.
 *
 * 1. An RC tag would auto-update every user, on BOTH channels: the desktop
 *    updater reads `releases/latest/download/latest.json` and GitHub resolves
 *    `releases/latest` to the newest non-prerelease release, while `npm publish`
 *    with no `--tag` stamps `latest`.
 * 2. `Test` ran before `Build`, so `tests/build/version-baked.test.ts` skipped
 *    and the since-removed monitor's artifact test PASSED with zero assertions on
 *    every CI run since it was written.
 *
 * Item 3 (NPM_TOKEN expiry) was resolved by #1878 — `publish.yml` has no
 * NPM_TOKEN at all, it uses npm Trusted Publishing (OIDC) — and item 4 (an
 * inert `.github/codeql/codeql-config.yml`) is a deletion, so neither is
 * asserted here.
 */
describe("#1748 a prerelease tag reaches neither update channel", () => {
  it("derives the desktop release's prerelease flag from the tag", () => {
    const job = jobOf("tauri-release.yml", "create-release");
    const step = (job.steps ?? []).find((s) => s.uses?.startsWith("actions/github-script@"));
    if (!step) throw new Error("create-release has no github-script step");
    const script = step.with?.script;
    if (typeof script !== "string") throw new Error("github-script step has no `script`");

    // Not "the literal `prerelease: tag.includes('-')` twice": one
    // `const prerelease = tag.includes('-')` passed to both calls is correct.
    expect(script).toContain("tag.includes('-')");
    expect(script).not.toContain("prerelease: false");
    // The reuse branch returns before createRelease, so a re-run on a tag whose
    // first run created the draft would otherwise inherit that run's flag — and
    // re-runs are normal for a four-platform signed build.
    expect(script).toContain("updateRelease");

    // Scoped to the updateRelease ARGUMENTS, not the whole script:
    // `context.repo.owner` is already in the script twice (listReleases,
    // createRelease), so a whole-script assertion passes green against the bare
    // `updateRelease({ owner, repo, … })` shorthand that ReferenceErrors at a
    // `v*` tag — the one thing this exists to prevent.
    const at = script.indexOf("updateRelease(");
    if (at === -1) throw new Error("no updateRelease( call to scope the repo assertion to");
    const call = script.slice(at, script.indexOf("});", at));
    expect(call).toContain("owner: context.repo.owner");
    expect(call).toContain("repo: context.repo.repo");
  });

  it("keeps the reuse branch's PATCH from moving `releases/latest` backwards", () => {
    // Review round 1. The reuse branch PATCHed unconditionally, and GitHub's
    // update-a-release endpoint defaults `make_latest` to TRUE. So re-running
    // this workflow on an OLDER tag — which its own comment calls normal for a
    // four-platform signed build — republished v0.25.0 as Latest while v0.26.0
    // was published, and tauri.conf.json points the updater at
    // `releases/latest/download/latest.json`: every installed 0.26.0 copy would
    // read a 0.25.0 manifest. Two independent halves, so assert both.
    const job = jobOf("tauri-release.yml", "create-release");
    const step = (job.steps ?? []).find((s) => s.uses?.startsWith("actions/github-script@"));
    const script = step?.with?.script;
    if (typeof script !== "string") throw new Error("github-script step has no `script`");

    // Half 1: the PATCH is skipped entirely when the flag is already right,
    // which is the case on every ordinary re-run.
    expect(script).toContain("existing[0].prerelease !== prerelease");
    const guardAt = script.indexOf("existing[0].prerelease !== prerelease");
    const callAt = script.indexOf("updateRelease(");
    expect(callAt).toBeGreaterThan(guardAt);

    // Half 2: the PATCH that DOES fire re-derives latest from date + semver
    // rather than forcing this release into it. Scoped to the call arguments —
    // a `make_latest` mentioned only in the surrounding comment is not a fix.
    const call = script.slice(callAt, script.indexOf("});", callAt));
    expect(call).toContain("make_latest: 'legacy'");
  });

  it("derives the npm dist-tag inside the publish step itself", () => {
    const job = jobOf("publish.yml", "publish");
    const hits = (job.steps ?? []).filter((s) => s.run?.includes("npm publish"));
    if (hits.length !== 1) {
      throw new Error(`expected exactly 1 \`npm publish\` step, found ${hits.length}`);
    }
    const step = hits[0] as Step;
    // Exact equality: the `case` arms and the publish line are ONE string, so
    // the derivation cannot be deleted or rewritten without reddening this.
    expect(step.run?.trim()).toBe(
      [
        "set -euo pipefail",
        'case "$TAG" in',
        "  *-*) NPM_TAG=next ;;",
        "  *)   NPM_TAG=latest ;;",
        "esac",
        'npm publish --provenance --access public --tag "$NPM_TAG"',
      ].join("\n"),
    );
    expect(step.env).toEqual({ TAG: "${{ inputs.tag || github.ref_name }}" });
    expect(step.if).toBeUndefined();
    expect(step["continue-on-error"]).toBeUndefined();
  });

  it("has no step anywhere that runs a bare `npm publish` without --tag", () => {
    for (const { file, job, step } of allSteps()) {
      if (!step.run?.includes("npm publish")) continue;
      expect(step.run, `${file}:${job} publishes without a --tag`).toContain("--tag");
    }
  });

  it("runs Build before Test in `check-unit`, so the dist-gated suites assert", () => {
    const steps = jobOf("ci.yml", "check-unit").steps ?? [];
    const build = steps.findIndex((s) => s.run?.trim() === "npm run build:server");
    const test = steps.findIndex((s) => /^npm test\b/.test(s.run?.trim() ?? ""));
    if (build === -1) throw new Error("ci.yml:check-unit has no `npm run build:server` step");
    if (test === -1) throw new Error("ci.yml:check-unit has no `npm test` step");
    // Reorder these back and both dist-gated suites silently stop asserting:
    // version-baked.test.ts skips, and build-artifact.test.ts skips visibly
    // only because #1748 replaced its two early `return`s with a skipIf.
    expect(build).toBeLessThan(test);
  });

  it("tells the release runbook which publish command a prerelease takes", () => {
    const skill = readFileSync(path.join(ROOT, ".claude/skills/release/SKILL.md"), "utf8");
    const publishLines = skill
      .split("\n")
      .filter((line) => line.includes("gh release edit") && line.includes("--draft=false"));
    if (publishLines.length === 0) {
      throw new Error("release SKILL.md has no step-7 publish command");
    }
    const prerelease = publishLines.filter((line) => line.includes("--prerelease"));
    const normal = publishLines.filter((line) => !line.includes("--prerelease"));
    if (prerelease.length === 0) throw new Error("SKILL.md has no prerelease publish branch");
    if (normal.length === 0) throw new Error("SKILL.md has no non-prerelease publish branch");

    // Whole-token, never `line.includes("--latest")`: the substring form goes
    // red on `--draft=false --prerelease --latest=false`, which is exactly the
    // line the fix introduces. Precedent: skill-instruction-contract.test.ts:257.
    const BARE_LATEST = /(^|\s)--latest(\s|$)/;
    expect(normal.some((line) => BARE_LATEST.test(line))).toBe(true);
    for (const line of prerelease) {
      expect(line).toContain("--latest=false");
      expect(BARE_LATEST.test(line), `prerelease branch pairs a bare --latest: ${line}`).toBe(
        false,
      );
    }
  });
});

/**
 * #1949 — the release jobs run the npm and cargo build with signing and
 * publishing credentials in scope. That exposure is ACCEPTED with a bound in
 * docs/security.md ("Accepted (bounded)"), not fixed, and the bound is only as
 * good as the tracked pins it rests on. The `--ignore-scripts` pin is the
 * #1832 block above; the SHA pins are `workflow-action-pin.test.ts`. This block
 * pins the rest: the triggers (the whole parsed `on:`, so an added
 * `workflow_dispatch` or branch trigger fails here rather than being an
 * unnoticed void condition), the environments the OIDC subjects bind to, the
 * lockfiles, and the register entry naming all three tests.
 */
describe("#1949 the accepted signing-job exposure keeps its tracked bound", () => {
  type Triggered = { on?: unknown; jobs?: Record<string, { environment?: unknown }> };
  const load = (file: string) =>
    parse(readFileSync(path.join(WORKFLOW_DIR, file), "utf8")) as Triggered;

  it("tauri-release.yml triggers on a pushed v* tag and nothing else", () => {
    expect(load("tauri-release.yml").on).toEqual({ push: { tags: ["v*"] } });
  });

  it("publish.yml triggers on a published release plus its tag-resolved dispatch, and nothing else", () => {
    const on = load("publish.yml").on as Record<string, unknown>;
    expect(Object.keys(on).sort()).toEqual(["release", "workflow_dispatch"]);
    expect(on.release).toEqual({ types: ["published"] });
    const dispatch = on.workflow_dispatch as { inputs?: Record<string, unknown> };
    expect(Object.keys(dispatch.inputs ?? {})).toEqual(["tag"]);
    // The dispatch is bounded by resolving its input through the tag namespace
    // and requiring a published release. Pin that the resolver still does both.
    const publish = jobOf("publish.yml", "publish");
    const resolve = stepByMarker(publish, "git/ref/tags/");
    expect(resolve.step.run).toContain("releases/tags/");
    // `toContain` alone is satisfied by a disarmed resolver (see the header's
    // ADR-051 rules), so pin what makes it refuse: it runs on every dispatch,
    // fails the job on any error, has no exit-code mask, and exits on a draft.
    expect(resolve.step.if).toBe("github.event_name == 'workflow_dispatch'");
    expect(resolve.step["continue-on-error"]).toBeUndefined();
    expect(publish["continue-on-error"]).toBeUndefined();
    expect(resolve.step.run?.split("\n")[0]).toBe("set -euo pipefail");
    expect(resolve.step.run).not.toMatch(/\|\|\s*true|\|\|\s*:/);
    expect(resolve.step.run).toContain('if [ "$draft" != "false" ]; then');
    // A dispatch checks out the resolved commit, never the dispatching ref.
    const checkout = (publish.steps ?? []).filter((step) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    expect(checkout).toHaveLength(1);
    expect(checkout[0]?.with?.ref).toBe("${{ steps.resolve.outputs.sha || github.ref }}");
  });

  it("the secret-holding jobs keep their environments", () => {
    expect(load("tauri-release.yml").jobs?.["build-tauri"]?.environment).toEqual({
      name: "release",
    });
    expect(load("publish.yml").jobs?.publish?.environment).toBe("npm");
  });

  it("build-tauri restores no build cache (bound item 5)", () => {
    // A tag build restores default-branch caches, and any code running in a
    // master-push CI job can save an entry under a predictable key. So the
    // signing job restores no cache at all: no cache action (any spelling;
    // action names are case-insensitive) and no `cache*` input on any action
    // (setup-node, setup-python, ...).
    const steps = jobOf("tauri-release.yml", "build-tauri").steps ?? [];
    const offenders = steps
      .filter((step) => {
        const uses = (step.uses ?? "").toLowerCase();
        const action = uses.split("@")[0] ?? "";
        const cacheAction = action.split("/").some((part) => part.includes("cache"));
        const cacheInput = Object.keys(step.with ?? {}).some((key) =>
          key.toLowerCase().startsWith("cache"),
        );
        return cacheAction || cacheInput;
      })
      .map((step) => step.name ?? step.uses);
    expect(offenders).toEqual([]);
  });

  it("the release builds with the Tauri CLI the lockfile pins (bound item 7)", () => {
    const steps = (jobOf("tauri-release.yml", "build-tauri").steps ?? []).filter((step) =>
      step.uses?.startsWith("tauri-apps/tauri-action@"),
    );
    expect(steps).toHaveLength(1);
    // With neither this nor the devDependency, the action installs the newest
    // 2.x globally. --no-install is what refuses to fetch any other copy.
    expect(steps[0]?.with?.tauriScript).toBe("npx --no-install tauri");

    const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
    const version = pkg.devDependencies["@tauri-apps/cli"];
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    const lock = JSON.parse(readFileSync(path.join(ROOT, "package-lock.json"), "utf8"));
    // The binary is a per-platform optional package: npm skips a missing one
    // without an error, so each release leg's must be in the lockfile.
    const legs = ["darwin-arm64", "darwin-x64", "linux-x64-gnu", "win32-x64-msvc"];
    for (const name of ["cli", ...legs.map((leg) => `cli-${leg}`)]) {
      const entry = lock.packages[`node_modules/@tauri-apps/${name}`];
      expect(entry?.version, name).toBe(version);
      expect(entry?.integrity, name).toMatch(/^sha512-/);
    }

    // The release runs this command only on a tag; run it here, on Windows too
    // (`vitest-windows`). `shell` because npx is a .cmd file there.
    const run = spawnSync("npx --no-install tauri --version", {
      cwd: ROOT,
      encoding: "utf8",
      shell: true,
    });
    expect(run.stdout.trim(), run.stderr).toBe(`tauri-cli ${version}`);

    // Local builds use the same copy. An older `cargo tauri` on the machine has an
    // installer template without a hook that installer-hook.nsi needs.
    for (const [name, script] of Object.entries<string>(pkg.scripts)) {
      expect(script, name).not.toMatch(/cargo tauri/);
    }
    expect(pkg.scripts["build:tauri"]).toMatch(/&& tauri build$/);
    expect(
      readFileSync(path.join(ROOT, "scripts/staging-update/build-staging.mjs"), "utf8"),
    ).not.toMatch(/run\("cargo"/);
  });

  it("the Apple credentials reach the build on the macOS legs only (bound item 8)", () => {
    const action = (jobOf("tauri-release.yml", "build-tauri").steps ?? []).find((step) =>
      step.uses?.startsWith("tauri-apps/tauri-action@"),
    );
    const apple = Object.entries(action?.env ?? {}).filter(([, value]) =>
      String(value).includes("secrets.APPLE_"),
    );
    expect(apple.map(([name]) => name).sort()).toEqual([
      "APPLE_API_ISSUER",
      "APPLE_API_KEY",
      "APPLE_CERTIFICATE",
      "APPLE_CERTIFICATE_PASSWORD",
      "APPLE_TEAM_ID",
    ]);
    for (const [name, value] of apple) {
      expect(value, name).toMatch(
        /^\$\{\{ matrix\.platform == 'macos-latest' && secrets\.APPLE_\w+ \|\| '' \}\}$/,
      );
    }
  });

  it("the Windows tag-only signing gate is pinned (backstop to the release environment)", () => {
    const gates = (jobOf("tauri-release.yml", "build-tauri").steps ?? []).filter(
      (step) => step.name === "Refuse to sign outside tag builds",
    );
    expect(gates).toHaveLength(1);
    const gate = gates[0] as Step & { shell?: string };
    expect(gate.if).toBe("matrix.platform == 'windows-latest'");
    expect(gate.shell).toBe("pwsh");
    expect(gate["continue-on-error"]).toBeUndefined();
    expect(gate.env).toEqual({ REF: "${{ github.ref }}" });
    expect(gate.run).toBe(
      [
        "if (-not $env:REF.StartsWith('refs/tags/v')) {",
        `  Write-Host "::error::Windows signing is restricted to v* tag builds; got ref '$env:REF'"`,
        "  exit 1",
        "}",
        'Write-Host "Tag ref OK: $env:REF"',
        "",
      ].join("\n"),
    );
  });

  it("no release step interpolates github.ref into a script body", () => {
    // A tag name may hold a quote; inside a script it becomes code. The ref
    // goes through `env:` instead.
    // Any expression naming tag text, anywhere inside it (`a || b` included),
    // in a shell body or a github-script body.
    const TAG_TEXT =
      /\$\{\{[^}]*\b(github\.(ref|ref_name|head_ref)|inputs\.tag|github\.event\.release\.(tag_name|name|body))\b/;
    for (const file of ["tauri-release.yml", "publish.yml"]) {
      for (const { job, step } of stepsOf(file)) {
        const where = `${file} ${job} ${step.name ?? step.uses}`;
        expect(step.run ?? "", where).not.toMatch(TAG_TEXT);
        expect(step.with?.script ?? "", where).not.toMatch(TAG_TEXT);
      }
    }
  });

  it("both lockfiles the bound relies on are committed", () => {
    for (const lock of ["package-lock.json", "src-tauri/Cargo.lock"]) {
      expect(existsSync(path.join(ROOT, lock)), lock).toBe(true);
    }
  });

  it("the register entry names the three tests that carry its bound", () => {
    const security = readFileSync(path.join(ROOT, "docs/security.md"), "utf8");
    const start = security.indexOf("- **[#1949](");
    if (start === -1) throw new Error("docs/security.md has no #1949 register entry");
    const end = security.indexOf("\n- **", start + 1);
    const entry = security.slice(start, end === -1 ? undefined : end);
    for (const test of [
      "release-ci-hygiene.test.ts",
      "workflow-action-pin.test.ts",
      "release-signing-gates.test.ts",
    ]) {
      expect(entry, test).toContain(test);
    }
    expect(entry).toContain("revisit by 2027-04-28");
  });
});

/**
 * #2687 — the desktop updater refuses an update whose `latest.json` names a
 * `minimum_macos` above the running Mac (`src-tauri/src/os_floor.rs`), because
 * macOS will not launch an app below its `LSMinimumSystemVersion`. The field
 * is written by `stamp-release-manifest` after every build leg and asserted by
 * `verify-release-manifest` before a human publishes. Like #1830, both first
 * execute at the next `v*` tag, so these assertions are the only thing holding
 * them. `macos-floor-wiring.test.ts` holds the value and the script.
 */
describe("#2687 the macOS floor is stamped into latest.json and verified", () => {
  const FILE = "tauri-release.yml";
  const STAMP_JOB = "stamp-release-manifest";
  const VERIFY_JOB = "verify-release-manifest";
  const job = (name: string) => jobOf(FILE, name);

  it("stamps after every build leg, with the exact body and env", () => {
    const stamp = job(STAMP_JOB);
    expect(stamp.needs).toEqual(["create-release", "build-tauri"]);
    expect(stamp.if).toBe("needs.build-tauri.result == 'success'");
    const { step } = stepByMarker(stamp, "# gate:macos-floor-stamp\n");
    expect(step.run).toBe(
      "# gate:macos-floor-stamp\nnode scripts/ci/release-macos-floor.mjs stamp\n",
    );
    expect(step.env).toEqual(RELEASE_ASSET_ENV);
    expect(step.if).toBeUndefined();
    expect(step["continue-on-error"]).toBeUndefined();
    expect(stamp["continue-on-error"]).toBeUndefined();
  });

  it("the stamp job stays outside #1949's bound: no environment, no build, one write grant", () => {
    // A secret-holding step, an `npm ci` or a build joining this job would put
    // a token-holding job in the accepted exposure's void list.
    const stamp = job(STAMP_JOB);
    expect(stamp.environment).toBeUndefined();
    expect(stamp.permissions).toEqual({ contents: "write" });
    const steps = stamp.steps ?? [];
    expect(steps).toHaveLength(2);
    expect(steps[0]?.uses?.startsWith("actions/checkout@")).toBe(true);
    expect(steps[0]?.with).toEqual({ "persist-credentials": false });
  });

  it("the verify job waits for the stamp and runs even when it failed", () => {
    // Without `!cancelled()` a failed stamp would leave the verify job SKIPPED,
    // and the gate a human reads before publishing would simply be absent.
    const verify = job(VERIFY_JOB);
    expect(verify.needs).toEqual(["create-release", "build-tauri", STAMP_JOB]);
    // Not `always()`: that would also run it after a cancelled workflow.
    expect(verify.if).toBe("${{ !cancelled() && needs.build-tauri.result == 'success' }}");
    expect(verify["continue-on-error"]).toBeUndefined();
    const { index, step } = stepByMarker(verify, "# gate:macos-floor-stamped\n");
    // Last, so the shape and signature gates still report when the stamp failed.
    expect(index).toBe((verify.steps ?? []).length - 1);
    expect(step.env).toEqual({ STAMP_RESULT: "${{ needs.stamp-release-manifest.result }}" });
    expect(step.run).toContain('test "$STAMP_RESULT" = success || {');
    expect(step.run).toContain("exit 1; }");
    expect(step.if).toBeUndefined();
    expect(step["continue-on-error"]).toBeUndefined();
  });

  it("verifies the published floor after checkout, with the exact body and env", () => {
    const verify = job(VERIFY_JOB);
    const { index, step } = stepByMarker(verify, "# gate:macos-floor-verify\n");
    expect(step.run).toBe(
      "# gate:macos-floor-verify\nnode scripts/ci/release-macos-floor.mjs verify\n",
    );
    expect(step.env).toEqual(RELEASE_ASSET_ENV);
    expect(step.if).toBeUndefined();
    expect(step["continue-on-error"]).toBeUndefined();
    const checkout = (verify.steps ?? []).findIndex((s) => s.uses?.startsWith("actions/checkout@"));
    if (checkout === -1) throw new Error(`${FILE}:${VERIFY_JOB} has no checkout step`);
    expect(checkout).toBeLessThan(index);
  });
});
