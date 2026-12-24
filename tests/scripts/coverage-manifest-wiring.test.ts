import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  KNOWN_UNTESTED_AREAS,
  MAX_EXEMPT_STATEMENTS,
} from "../../scripts/ci/coverage-manifest.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf-8")) as {
  scripts: Record<string, string>;
  devDependencies: Record<string, string>;
};
const manifestScript = readFileSync(path.join(ROOT, "scripts/ci/coverage-manifest.mjs"), "utf-8");
const vitestConfigRaw = readFileSync(path.join(ROOT, "vitest.config.ts"), "utf-8");

/**
 * The config with `//` comments stripped.
 *
 * Every check below is a source-shape check, and the comments in
 * `vitest.config.ts` quote the very patterns those checks forbid -- the
 * negated-include finding is written out verbatim there so the next reader
 * knows why it must not come back. Matching against the raw text therefore
 * fails on the explanation rather than the code. Learned the expensive way:
 * the first version of this file did exactly that and reported the fixed
 * config as broken.
 */
const vitestConfig = vitestConfigRaw
  .split(/\r?\n/)
  .filter((l) => !l.trimStart().startsWith("//"))
  .join("\n");

/**
 * Unit 3 publishes a coverage BASELINE, and Unit 13 turns the numbers in it
 * into enforced per-module floors with at most a one-point rounding allowance.
 * So the failure that matters here is not "coverage dropped" -- nothing gates
 * on the level yet, deliberately. It is the baseline being produced by a run
 * that measured less than it appears to, because that error is invisible in the
 * output and gets frozen into a gate later.
 *
 * This repo has produced that exact shape three times (#1229, #1399, #1529).
 * It produced it again here: see the negated-include finding below.
 */
describe("the coverage baseline measures what it claims", () => {
  it("keeps the node project's exclusion out of `include`", () => {
    // THE BUG THIS UNIT FOUND, and the reason the rest of this file exists.
    //
    // `include: ["tests/**/*.test.ts", "!tests/client/**/*.test.ts"]` selects
    // exactly the right 324 files -- verified by diffing
    // `vitest list --project=node --filesOnly` across both spellings -- and
    // collects NO V8 coverage for any of them. Measured: with the negation,
    // `vitest run --project=node <test> --coverage` reports `Unknown% ( 0/0 )`
    // and exits 0. A run spanning both projects aggregates to the same 0/0, so
    // EVERY whole-suite coverage run reported nothing, successfully.
    //
    // Pinned as a source-shape check rather than by running coverage, because
    // running it costs six minutes and this has to be cheap enough to sit in
    // the ordinary suite.
    // Each anchor is checked before it is used. Without that, a renamed project
    // or a reformatted `include:` makes `indexOf` return -1, the slice comes out
    // empty, and `expect("").not.toContain('"!')` passes -- a vacuous pass on
    // the one assertion guarding this unit's headline bug. Review found exactly
    // that; the sibling test three cases down already had the guard.
    const nodeAt = vitestConfig.indexOf('name: "node"');
    expect(nodeAt, "no node project found in vitest.config.ts").toBeGreaterThan(-1);
    const nodeProject = vitestConfig.slice(nodeAt);

    const includeAt = nodeProject.indexOf("include:");
    expect(includeAt, "the node project declares no `include`").toBeGreaterThan(-1);
    const closeAt = nodeProject.indexOf("]", includeAt);
    expect(closeAt, "the node project's `include` array is unterminated").toBeGreaterThan(
      includeAt,
    );

    const include = nodeProject.slice(includeAt, closeAt);
    expect(include, "empty include slice -- the anchors matched nothing").not.toHaveLength(0);
    expect(
      include,
      "a negated pattern in the node project's `test.include` silently disables V8 " +
        "coverage for every file it selects. Use `exclude` instead.",
    ).not.toContain('"!');
  });

  it("scopes coverage to every measurable source family, not just .ts", () => {
    // `include: ["src/**/*.ts"]` cannot match a bare `.svelte` filename, so all
    // 101 components were absent from the report -- which in the output is
    // indistinguishable from being measured at 0%. They ARE measurable:
    // rendering ActivityTray.svelte reports it at 88.62% statements, and
    // Root.svelte's uncovered range is 6-7, its only two markup lines.
    const cov = vitestConfig.slice(vitestConfig.indexOf("coverage: {"));
    expect(cov).toContain('"src/**/*.ts"');
    expect(cov, "Svelte components are measurable here; see the config comment").toContain(
      '"src/**/*.svelte"',
    );
  });

  it("declares coverage at the root, where projects cannot shadow it", () => {
    // `TestProject._configureServer` overwrites a project-level `coverage` with
    // the root's unconditionally, and the types are identical at both levels --
    // so a per-project block is discarded with no error anywhere.
    const projectsAt = vitestConfig.indexOf("projects: [");
    const coverageAt = vitestConfig.indexOf("coverage: {");
    const projectsEnd = vitestConfig.indexOf("\n    ],", projectsAt);
    expect(projectsAt).toBeGreaterThan(-1);
    expect(coverageAt, "coverage must sit outside the `projects` array").toBeGreaterThan(
      projectsEnd,
    );
  });

  it("ships the provider it names", () => {
    // Without `@vitest/coverage-v8`, `vitest --coverage` exits 1 with
    // MISSING DEPENDENCY before collecting anything -- loud, which is right.
    // Pinned so the script cannot outlive the dependency.
    expect(pkg.devDependencies["@vitest/coverage-v8"]).toBeDefined();
    expect(vitestConfig).toContain('provider: "v8"');
  });

  it("runs the manifest in its own step, unconditional except for cancellation", () => {
    // This asserted that `test:coverage`'s `&&` chain could not be weakened to
    // `;` or `||`. **There is no chain now** (#1862): any vitest exit
    // short-circuited it, so the manifest and the gate never ran and the job's
    // red said nothing about the floors. The manifest is its own step, and the
    // ordering guarantee the `&&` used to provide is restated inside
    // `coverage-gate.mjs` as a precondition — it refuses, with exit 3, when
    // there is no manifest to vouch for the measurement.
    //
    // The disarm surface moved with it. `npm run coverage:manifest || true` in
    // ci.yml leaves package.json byte-identical and `continue-on-error` absent,
    // so the step's own shell line is pinned by exact equality here — the
    // `typecheck-tests-wiring.test.ts` idiom, which subsumes the whole
    // exit-code-masking family in one assertion.
    expect(pkg.scripts["coverage:manifest"]).toBe("node scripts/ci/coverage-manifest.mjs");

    // The json-summary reporter is what the manifest reads. Without it the
    // script fails closed, but failing for a missing-file reason reads as a
    // broken script rather than a missing reporter.
    expect(pkg.scripts["test:coverage"], "no test:coverage script").toContain("json-summary");

    const workflow = parse(readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf-8")) as {
      jobs: Record<
        string,
        { steps?: { run?: string; if?: string; "continue-on-error"?: boolean }[] }
      >;
    };
    const step = (workflow.jobs.coverage.steps ?? []).find((s) =>
      s.run?.includes("coverage:manifest"),
    );
    expect(step, "the coverage job never runs coverage:manifest").toBeDefined();
    expect(step?.run?.trim()).toBe("npm run coverage:manifest");
    // Literal equality: `success()` re-creates the short-circuit this change
    // removed, and `always()` would run the manifest on a cancelled job.
    expect(step?.if).toBe("${{ !cancelled() }}");
    expect(step?.["continue-on-error"], "the manifest step swallows its own failure").toBeFalsy();
  });

  // The script's REFUSAL LOGIC is not tested here. It lives in
  // `coverage-manifest.test.ts`, which imports `buildManifest` and drives every
  // refusal with a synthetic summary.
  //
  // That split is the correction to how this file was first written. It pinned
  // the script's source TEXT -- `toContain("total.statements.total === 0")` and
  // similar -- which reads like coverage and is not: the anti-partial-run
  // check, by the script's own comment the most load-bearing thing in it, could
  // be deleted outright with every assertion here still green. A string pin
  // proves a string is present, never that the code does anything. What is left
  // in this file is the genuinely textual half: config shape, npm script, CI
  // job, and the cross-file consistency checks below.

  it("carries a reason on every known-untested exemption", () => {
    // Read from the imported object rather than regexed out of the source, so a
    // reformat cannot make this pass by matching nothing. The earlier version
    // sliced between two literal anchors and extracted keys with a regex
    // assuming exact indentation -- and one of its anchors named a function
    // this file no longer has.
    const entries = Object.entries(KNOWN_UNTESTED_AREAS as Record<string, { reason?: string }>);
    expect(entries.length, "no exemptions at all -- has the shape changed?").toBeGreaterThan(0);
    for (const [id, entry] of entries) {
      // A bare key would let an exemption be added with nothing recording
      // whether it means "untested" or "the run missed it".
      expect(entry.reason, `${id} has no reason`).toBeTruthy();
      expect((entry.reason ?? "").length, `${id}'s reason is too short to be one`).toBeGreaterThan(
        40,
      );
    }
  });

  it("keeps the exemption ceiling small enough to mean something", () => {
    // Pinned to its LITERAL value, deliberately. Every behavioural test around
    // this constant reads it dynamically (`MAX_EXEMPT_STATEMENTS + 1`), which
    // is right for testing the boundary and useless for bounding it: raising
    // the constant to 10_000 keeps all of them green, and the hatch it exists
    // to narrow quietly opens. Widening it should be a decision someone makes
    // here, not a number someone edits.
    expect(MAX_EXEMPT_STATEMENTS).toBe(25);
  });

  it("keeps vitest isolation on, which the timing warning depends on", () => {
    // `expectWithinMs`'s "suspended" warning fires once per module instance,
    // and that is once per FILE only because Vitest's default `isolate: true`
    // gives each test file a fresh module registry. Turn isolation off as a
    // perf tuning and the suspended sites share one module: the first
    // prints, the others suspend their bounds in silence -- which is the
    // condition the warning exists to make visible.
    expect(vitestConfig, "isolation disabled -- see tests/helpers/timing.ts").not.toMatch(
      /isolate:\s*false/,
    );
  });

  it("sets TANDEM_COVERAGE in exactly one place", () => {
    // `expectWithinMs` disables every wall-clock assertion in
    // SUSPENDED_TIMING_SITES when this is set, and nothing about that
    // suspension is visible in ordinary test output. So
    // the blast radius of the variable IS the safety argument: if it leaked
    // into `npm test`, the pre-push hook or CI `check`, those bounds would stop
    // asserting with nothing anywhere saying so -- the same "riding on luck"
    // problem the helper was written to fix, relocated to the env boundary.
    //
    // This repo has the precedent: an ambient `VITE_TANDEM_*` baked into a
    // shipped client, which is why `scripts/build-client.mjs` deletes those
    // before building.
    const setters: string[] = [];
    for (const [file, text] of [
      ["package.json", readFileSync(path.join(ROOT, "package.json"), "utf-8")],
      ["ci.yml", readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf-8")],
      [".husky/pre-push", readFileSync(path.join(ROOT, ".husky/pre-push"), "utf-8")],
      [".husky/pre-commit", readFileSync(path.join(ROOT, ".husky/pre-commit"), "utf-8")],
    ] as const) {
      for (const line of text.split(/\r?\n/)) {
        if (/TANDEM_COVERAGE\s*[=:]/.test(line)) setters.push(`${file}: ${line.trim()}`);
      }
    }
    expect(setters, "TANDEM_COVERAGE is set nowhere -- test:coverage should set it").not.toEqual(
      [],
    );
    expect(
      setters.filter((s) => !s.startsWith("package.json:")),
      "TANDEM_COVERAGE must be set only by the test:coverage script",
    ).toEqual([]);
    expect(
      setters.filter((s) => !s.includes('"test:coverage"')),
      "TANDEM_COVERAGE appears in a package.json script other than test:coverage",
    ).toEqual([]);
  });

  it("lists every suspended timing assertion, with none missing", () => {
    // `expectWithinMs` no-ops under TANDEM_COVERAGE=1 because a wall-clock upper
    // bound measures the profiler during an instrumented run. That is a real
    // reduction in what the coverage run verifies, so the artifact has to name
    // the sites -- and this asserts the named set IS the actual set, so a new
    // call site cannot appear and go unmentioned.
    // Two files match this grep without being suspended sites, and both are
    // excluded by DERIVING their paths rather than writing them as literals --
    // a literal is itself a match, which is the trap this went through twice.
    //
    //   - `tests/helpers/timing.ts` declares the helper. Its definition line is
    //     a call-shaped match; it is the module referenced, never a site.
    //   - THIS file, whose grep argument and failure message both contain the
    //     name. Narrowing the pattern to the call form `expectWithinMs(` did not
    //     help: that string then appears here too, one level deeper.
    //
    // Worth recording why the original defect survived every run of this test
    // and all eight mutation proofs. `git grep` searches TRACKED files, and this
    // file was untracked until the commit that introduced it -- so it passed by
    // being invisible to its own search. A green result is only evidence if a
    // broken version would have looked different, and before `git add` no
    // version of this could have looked different. Any self-scanning check has
    // that blind spot for exactly as long as it is new.
    const SELF = path.relative(ROOT, fileURLToPath(import.meta.url)).replace(/\\/g, "/");
    const HELPER = path
      .relative(ROOT, fileURLToPath(new URL("../helpers/timing.ts", import.meta.url)))
      .replace(/\\/g, "/");

    const found = execFileSync("git", ["grep", "-l", "expectWithinMs", "--", "tests/"], {
      cwd: ROOT,
      encoding: "utf-8",
    })
      .split("\n")
      .filter(Boolean)
      .filter((f) => f !== HELPER && f !== SELF)
      .sort();

    const declared = [
      ...manifestScript.matchAll(/SUSPENDED_TIMING_SITES[\s\S]*?\[([\s\S]*?)\]/g),
    ][0]?.[1];
    expect(declared, "coverage-manifest.mjs has no SUSPENDED_TIMING_SITES list").toBeDefined();

    for (const file of found) {
      expect(declared, `${file} calls expectWithinMs but the manifest does not list it`).toContain(
        file,
      );
    }
    const listedCount = (declared as string).split('"').filter((s) => s.includes("tests/")).length;
    expect(listedCount, "the manifest lists a site that no longer exists").toBe(found.length);
  });

  it("publishes the artifact from CI without gating on the level", () => {
    const workflow = parse(readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf-8")) as {
      jobs: Record<
        string,
        {
          steps?: {
            name?: string;
            run?: string;
            uses?: string;
            with?: Record<string, unknown>;
            if?: string;
            "continue-on-error"?: boolean;
          }[];
          "continue-on-error"?: boolean;
        }
      >;
    };
    const job = workflow.jobs.coverage;
    expect(job, "no `coverage` job in ci.yml").toBeDefined();

    const steps = job.steps ?? [];
    const run = steps.find((s) => s.run?.includes("coverage:merge"));
    expect(run, "the coverage job never runs coverage:merge").toBeDefined();
    // No `|| true` on the measurement. The unit's instruction is that no
    // repository-wide THRESHOLD is enforced -- that is a statement about the
    // coverage level, not a licence for the job to pass when it could not
    // measure. Those are different questions and #1229 is what conflating them
    // costs.
    expect(run?.run).not.toContain("|| true");

    // `continue-on-error` is a YAML attribute on the step and on the job -- a
    // SIBLING of `run:`, never text inside the shell command. Asserting
    // `run.run` does not contain the string, as this did, is close to
    // unconditionally true: nobody writes those words in a bash line, so the
    // check passed whether or not the attribute was actually set. Both places
    // it can appear are now read as the parsed fields they are.
    expect(run?.["continue-on-error"], "the measurement step swallows its own failure").toBeFalsy();
    expect(job["continue-on-error"], "the coverage job swallows its own failure").toBeFalsy();

    const upload = steps.find((s) => s.uses?.startsWith("actions/upload-artifact"));
    expect(upload, "the coverage job produces no artifact").toBeDefined();
    // Uploaded unconditionally, not `if: success()`: the manifest is most worth
    // reading on the run where something went wrong.
    //
    // Asserted on the value being PRESENT, never with a default. This was
    // written `upload?.if ?? "always()"`, which passes when the `if:` key is
    // absent -- and absent is precisely the regression, because a step with no
    // `if:` gets Actions' success()-like default. The fallback made the check
    // agree with the thing it was meant to catch.
    expect(
      upload?.if,
      "the upload step has no `if:` -- Actions defaults it to success()",
    ).toBeDefined();
    expect(upload?.if).toContain("always()");
  });
});
