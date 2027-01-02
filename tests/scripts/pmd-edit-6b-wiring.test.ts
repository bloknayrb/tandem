/**
 * Pins the page-editing end-to-end check (6b, ADR-063 rule 7) and its advisory
 * CI job `pmd-edit-6b` from inside `check` (ADR-051): the legs, the proof that
 * refuses a green run built of skips, the suite's own ports and app data, and
 * where the harness's engine switch may be set. This test reads files and
 * drives the proof's judge on crafted reports; it cannot see the job's results.
 */
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { CONFIG, judge, LEG_TESTS, REPORT } from "../../scripts/ci/pmd-edit-6b-proof.mjs";
import { PMD_EDIT_APP_DATA_BASENAME, PMD_EDIT_APP_DATA_DIR } from "../../scripts/e2e-paths.js";
import { LEGS, REQUIRED_6B_LEGS } from "../../scripts/pmd-fidelity/constants.js";
import {
  PMD_EDIT_MCP_PORT,
  PMD_EDIT_VITE_PORT,
  PMD_EDIT_WS_PORT,
} from "../../scripts/test-ports.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (p: string) => readFileSync(path.join(ROOT, p), "utf8");

interface Step {
  name?: string;
  run?: string;
  uses?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
  if?: string;
  "timeout-minutes"?: number;
}
const ciText = read(".github/workflows/ci.yml");
const ci = parse(ciText) as {
  jobs: Record<
    string,
    {
      "runs-on"?: string;
      permissions?: Record<string, string>;
      strategy?: { "fail-fast"?: boolean; matrix?: { include?: { os: string; leg: string }[] } };
      "continue-on-error"?: unknown;
      "timeout-minutes"?: number;
      steps: Step[];
    }
  >;
};
const job = ci.jobs["pmd-edit-6b"];
const config = read(CONFIG);
const SUITE = "tests/pmd-edit";
const suiteFiles = readdirSync(path.join(ROOT, SUITE)).map((f) => `${SUITE}/${f}`);

/** A Playwright JSON report of `titles`, each run once as `project` with `status`. */
function report(titles: string[], project: string, status = "passed") {
  return {
    suites: [
      {
        title: "edit-on-page.spec.ts",
        specs: titles.map((title) => ({
          title,
          tests: [
            {
              projectName: project,
              status: status === "passed" ? "expected" : "unexpected",
              results: [{ status }],
            },
          ],
        })),
      },
    ],
  };
}

describe("pmd-edit-6b job", () => {
  it("runs one leg per engine, on its runner, without failing the others", () => {
    const legs = job.strategy?.matrix?.include ?? [];
    expect(legs.map((l) => l.leg).sort()).toEqual([...LEGS].sort());
    expect(Object.fromEntries(legs.map((l) => [l.leg, l.os]))).toEqual({
      chromium: "ubuntu-latest",
      webkit: "macos-15-intel",
      msedge: "windows-latest",
    });
    expect(job["runs-on"]).toBe("${{ matrix.os }}");
    expect(job.strategy?.["fail-fast"]).toBe(false);
  });

  it("is hardened like pmd-fidelity", () => {
    expect(job.permissions).toEqual({ contents: "read" });
    const checkout = job.steps.find((s) => s.uses?.startsWith("actions/checkout@"));
    expect(checkout?.with?.["persist-credentials"]).toBe(false);
    for (const s of job.steps) if (s.uses) expect(s.uses, s.uses).toMatch(/@[0-9a-f]{40}$/);
    const runs = job.steps.map((s) => s.run ?? "").join("\n");
    expect(runs).toContain("npm ci --ignore-scripts");
    expect(runs).not.toMatch(/npm (ci|install)(?! --ignore-scripts)/);
    expect(JSON.stringify(job)).not.toContain("secrets.");
  });

  it("builds the server, then runs the suite only through the proof", () => {
    const runs = job.steps.map((s) => s.run ?? "");
    const build = runs.indexOf("npm run build:server");
    const proof = job.steps.findIndex((s) => s.run === "node scripts/ci/pmd-edit-6b-proof.mjs");
    expect(build).toBeGreaterThanOrEqual(0);
    expect(proof).toBeGreaterThan(build);
    expect(job.steps[proof].env).toEqual({ PMD_EDIT_LEG: "${{ matrix.leg }}" });
    expect(runs.join("\n")).not.toContain("playwright test");
  });

  it("a slow leg fails its step, not the job, and still uploads", () => {
    // A cancelled job runs no failure() step, so the proof's own limit must sit
    // under the job's, and the upload must also run on cancel.
    const proof = job.steps.find((s) => s.run === "node scripts/ci/pmd-edit-6b-proof.mjs");
    const jobLimit = job["timeout-minutes"] ?? 0;
    const stepLimit = proof?.["timeout-minutes"] ?? 0;
    expect(stepLimit).toBeGreaterThan(0);
    expect(jobLimit - stepLimit).toBeGreaterThanOrEqual(10);
    const upload = job.steps.find((s) => s.uses?.startsWith("actions/upload-artifact@"));
    expect(upload?.if).toBe("failure() || cancelled()");
    // The longest test's own limit stays under the step's.
    const spec =
      read(`${SUITE}/edit-on-page.spec.ts`) +
      read(`${SUITE}/far-pages.spec.ts`) +
      read(`${SUITE}/samples.spec.ts`);
    // In minutes, from either form a spec writes: `N * 60_000` or plain ms.
    const limits = [...spec.matchAll(/setTimeout\(([\d_]+)( \* 60_000)?\)/g)].map((m) => {
      const n = Number(m[1].replaceAll("_", ""));
      // The multiplier's own group: a plain 60_000 or 160_000 is milliseconds.
      return m[2] ? n : n / 60_000;
    });
    expect(limits.length).toBeGreaterThanOrEqual(3);
    const longest = Math.max(...limits);
    expect(longest).toBeLessThan(stepLimit);
  });

  it("is advisory: no leg is required while editing on the page is dark", () => {
    // A flip PR lists its engine here and makes its leg a required check.
    expect(REQUIRED_6B_LEGS).toEqual([]);
    expect(job["continue-on-error"]).toBeUndefined();
  });
});

describe("pmd-edit-6b proof", () => {
  it("names a list for every leg, each starting with the engine check", () => {
    expect(Object.keys(LEG_TESTS).sort()).toEqual([...LEGS].sort());
    for (const leg of LEGS) {
      const list = LEG_TESTS[leg] as string[];
      expect(list[0]).toBe("the window is this leg's engine, and the server lit it");
      expect(new Set(list).size).toBe(list.length);
    }
  });

  it("names only tests the specs define", () => {
    const spec = read(`${SUITE}/edit-on-page.spec.ts`) + read(`${SUITE}/far-pages.spec.ts`);
    // The samples' titles are made from their file names, one test per file.
    const samples = read(`${SUITE}/samples.spec.ts`);
    const SAMPLE =
      /^samples: (\S+) (opens in the mode, places its words, and keeps typing in its block)$/;
    const looped = loopedTitles(spec + samples);
    for (const t of Object.values(LEG_TESTS).flat() as string[]) {
      const m = SAMPLE.exec(t);
      if (looped.includes(t)) continue;
      if (!m) expect(spec + samples, t).toContain(`test(${JSON.stringify(t)}`);
      else {
        expect(samples, t).toContain(`/${m[1]}", words:`);
        expect(samples, t).toContain(`test(\`samples: \${path.basename(file)} ${m[2]}\``);
      }
    }
    // Every sample the spec runs is on the Edge leg's list.
    const files = [...samples.matchAll(/\{ file: "[^"]*\/([^"/]+)", words: \d+ \}/g)].map(
      (m) => m[1],
    );
    expect(files.length).toBeGreaterThan(5);
    const edge = (LEG_TESTS.msedge as string[]).filter((t) => SAMPLE.test(t));
    expect(edge.map((t) => SAMPLE.exec(t)?.[1]).sort()).toEqual([...files].sort());
  });

  // The other way round (PR 3027 review 22): a test a spec adds is on a leg's
  // list, or \`judge\` fails the leg that runs it, which the check above misses.
  it("lists every test the specs define", () => {
    const spec = read(`${SUITE}/edit-on-page.spec.ts`) + read(`${SUITE}/far-pages.spec.ts`);
    const samples = read(`${SUITE}/samples.spec.ts`);
    const literal = [...(spec + samples).matchAll(/\btest\(("(?:[^"\\]|\\.)*")/g)].map(
      (m) => JSON.parse(m[1]) as string,
    );
    const listed = new Set(Object.values(LEG_TESTS).flat() as string[]);
    for (const t of [...literal, ...loopedTitles(spec + samples)]) expect(listed, t).toContain(t);
    expect(loopedTitles(spec).length).toBeGreaterThan(0);
  });

  it("accepts a full passing report of the leg", () => {
    for (const leg of LEGS) expect(judge(report(LEG_TESTS[leg], leg), leg)).toEqual([]);
  });

  it("refuses skips, failures, missing or extra tests, and another engine's run", () => {
    const want = LEG_TESTS.msedge as string[];
    expect(judge(report(want, "msedge", "skipped"), "msedge")).not.toEqual([]);
    expect(judge(report(want, "msedge", "failed"), "msedge")).not.toEqual([]);
    expect(judge(report(want.slice(1), "msedge"), "msedge")).not.toEqual([]);
    expect(judge(report([...want, "something new"], "msedge"), "msedge")).not.toEqual([]);
    expect(judge(report(want, "chromium"), "msedge")).not.toEqual([]);
    expect(judge(report(want, "msedge"), "webkit")).not.toEqual([]);
    expect(judge({ suites: [] }, "msedge")).not.toEqual([]);
    expect(judge(null, "msedge")).not.toEqual([]);
    expect(judge(report(want, "msedge"), "firefox")).not.toEqual([]);
  });

  it("refuses a flaky pass (a retry that passed)", () => {
    const r = report(LEG_TESTS.webkit, "webkit");
    r.suites[0].specs[1].tests[0].results = [{ status: "failed" }, { status: "passed" }];
    r.suites[0].specs[1].tests[0].status = "flaky";
    expect(judge(r, "webkit")).not.toEqual([]);
  });

  it("reads the report the config writes", () => {
    expect(path.relative(ROOT, REPORT)).toBe(path.join("test-results", "pmd-edit-6b.json"));
    expect(config).toContain('outputFile: resolve(ROOT, "test-results/pmd-edit-6b.json")');
  });
});

describe("tests/pmd-edit config", () => {
  it("has no retries, its own guard and its own ports", () => {
    expect(config).toMatch(/retries: 0\b/);
    expect(config).toContain('globalSetup: "./global-setup.ts",');
    expect(read(`${SUITE}/global-setup.ts`)).toContain(
      "makeGuard({\n  vitePort: PMD_EDIT_VITE_PORT,\n  wsPort: PMD_EDIT_WS_PORT,\n  mcpPort: PMD_EDIT_MCP_PORT,\n  appDataDir: PMD_EDIT_APP_DATA_DIR,\n})",
    );
    for (const name of [
      "PMD_EDIT_VITE_PORT",
      "PMD_EDIT_WS_PORT",
      "PMD_EDIT_MCP_PORT",
      "PMD_EDIT_APP_DATA_DIR",
    ])
      expect(config, name).toContain(name);
    expect(new Set([PMD_EDIT_VITE_PORT, PMD_EDIT_WS_PORT, PMD_EDIT_MCP_PORT]).size).toBe(3);
    expect(path.basename(PMD_EDIT_APP_DATA_DIR)).toBe(PMD_EDIT_APP_DATA_BASENAME);
  });

  it("runs the default page at scale 1 on every leg", () => {
    // A device preset's deviceScaleFactor (Desktop Safari's is 2) beats the
    // top-level one, so the project's own must come after the spread.
    expect(config).toContain(
      "use: { ...browser, viewport: { width: 1400, height: 1000 }, deviceScaleFactor: 1 },",
    );
  });

  it("sits outside the ordinary E2E suite", () => {
    expect(config).toMatch(/testDir: CONFIG_DIR/);
    expect(read("playwright.config.ts")).toContain('testDir: "tests/e2e"');
    expect(SUITE.startsWith("tests/e2e")).toBe(false);
  });

  it("imports nothing from the ordinary suite that names its ports or app data", () => {
    for (const f of suiteFiles) {
      const src = read(f);
      expect(src, f).not.toMatch(/\bE2E_[A-Z_]+/);
      const fromE2e = [...src.matchAll(/import \{([^}]*)\} from "\.\.\/e2e\/helpers"/g)].map((m) =>
        m[1].trim(),
      );
      for (const names of fromE2e) expect(names, f).toBe("McpTestClient");
    }
  });

  it("builds every MCP client with this suite's URL", () => {
    for (const f of suiteFiles) {
      const src = read(f);
      for (const m of src.matchAll(/new McpTestClient\(([^)]*)\)/g))
        expect(m[1], f).toBe("PMD_EDIT_MCP_URL");
    }
    expect(read(`${SUITE}/pmd-edit-helpers.ts`)).toContain(
      "export const PMD_EDIT_MCP_URL = `http://127.0.0.1:${PMD_EDIT_MCP_PORT}/mcp`;",
    );
  });
});

describe("the harness's engine switch", () => {
  const SWITCH = "TANDEM_PMD_EDIT_HARNESS";

  it("is set by this suite's backend alone, to the leg", () => {
    expect(config).toContain(`${SWITCH}: leg as string,`);
    expect(config.split(`${SWITCH}:`).length - 1).toBe(1);
  });

  it("is forced off in the ordinary and perf suites' backends", () => {
    for (const f of ["playwright.config.ts", "tests/perf/playwright.config.ts"])
      expect(read(f), f).toContain(`${SWITCH}: "",`);
  });

  it("appears in no tracked file but these", () => {
    // Each named here: the suite that sets it, the two that force it off, its
    // one reader, and files that only name it. A new script or config that
    // could set it fails until it is listed with its reason.
    const named = execFileSync("git", ["grep", "-l", SWITCH], { cwd: ROOT, encoding: "utf8" })
      .split("\n")
      .filter(Boolean)
      .sort();
    expect(named).toEqual([
      "docs/security.md", // describes it
      "playwright.config.ts", // forces it off
      "src/server/file-io/pmd-edit-engines.ts", // its one reader
      "tests/perf/playwright.config.ts", // forces it off
      "tests/pmd-edit/playwright.config.ts", // sets it, to the leg
      "tests/scripts/models-dev-allowance-wiring.test.ts", // names it in a comment
      "tests/scripts/pmd-edit-6b-wiring.test.ts", // this file
    ]);
  });

  it("is never set by CI, and nor is the by-hand browser override", () => {
    expect(ciText).not.toContain(SWITCH);
    expect(ciText).not.toContain("PMD_EDIT_BROWSER");
  });
});

/**
 * The titles of tests a spec makes in a loop over literal strings
 * (\`for (const at of ["end", "start"]) test(\`… ${at} …\`\`).
 */
function loopedTitles(spec: string): string[] {
  const out: string[] = [];
  const loop = /for \(const (\w+) of \[([^\]]*)\](?: as const)?\) \{\s*test\(`([^`]*)`/g;
  for (const m of spec.matchAll(loop)) {
    const values = [...m[2].matchAll(/"([^"]*)"/g)].map((v) => v[1]);
    for (const v of values) out.push(m[3].split(`\${${m[1]}}`).join(v));
  }
  return out;
}
