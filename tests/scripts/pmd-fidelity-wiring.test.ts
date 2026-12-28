/**
 * Pins the .pmd fidelity check (`scripts/pmd-fidelity.ts`) and its advisory
 * CI job `pmd-fidelity` from inside `check` (ADR-051): the legs, the command,
 * the bounds file, which legs only measure, and the job's hygiene. This test
 * reads files only; it cannot see the job's results.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  GOLDEN_PATH,
  LEGS,
  REQUIRED_LEGS,
  SAMPLES,
  stepName,
  ZOOM_STEPS,
} from "../../scripts/pmd-fidelity/constants.js";
import { ZOOM_MAX, ZOOM_MIN } from "../../src/shared/constants.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (p: string) => readFileSync(path.join(ROOT, p), "utf8");

interface Step {
  name?: string;
  run?: string;
  uses?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
  if?: string;
}
interface MatrixLeg {
  os: string;
  leg: string;
  browser: string;
  measure: string;
}
const ci = parse(read(".github/workflows/ci.yml")) as {
  jobs: Record<
    string,
    {
      "runs-on"?: string;
      permissions?: Record<string, string>;
      strategy?: { matrix?: { include?: MatrixLeg[] } };
      steps: Step[];
    }
  >;
};
const job = ci.jobs["pmd-fidelity"];
const bounds = JSON.parse(read("scripts/pmd-fidelity/bounds.json")) as {
  startPt: number;
  agreementPt: number;
  legs: Record<
    string,
    { a: number; k: number; steps: number[]; measured: string; browser: string }
  >;
};

describe("pmd-fidelity wiring", () => {
  it("has one matrix leg per engine, on its runner", () => {
    const legs = job.strategy?.matrix?.include ?? [];
    expect(legs.map((l) => l.leg)).toEqual([...LEGS]);
    expect(Object.fromEntries(legs.map((l) => [l.leg, l.os]))).toEqual({
      chromium: "ubuntu-latest",
      webkit: "macos-latest",
      msedge: "windows-latest",
    });
    // WebKit's macos-latest leg runs on an Intel Mac, like rust-test's.
    expect(job["runs-on"]).toBe(
      "${{ matrix.os == 'macos-latest' && 'macos-15-intel' || matrix.os }}",
    );
  });

  it("only measures a leg whose bounds are not recorded, and checks every leg that has them", () => {
    for (const l of job.strategy?.matrix?.include ?? []) {
      expect(l.measure, l.leg).toBe(bounds.legs[l.leg] ? "" : "--measure");
    }
  });

  it("runs the check by its npm script for the matrix leg", () => {
    const run = job.steps.find((s) => s.name === "Fidelity check");
    expect(run?.run).toBe(
      "npm run check:pmd-fidelity -- --leg ${{ matrix.leg }} ${{ matrix.measure }}",
    );
    expect(JSON.parse(read("package.json")).scripts["check:pmd-fidelity"]).toBe(
      "tsx scripts/pmd-fidelity.ts",
    );
  });

  it("installs HarfBuzz in the job only, pinned, with no install scripts", () => {
    const install = job.steps.find((s) => s.name === "Install HarfBuzz (this job only)");
    expect(install?.run).toBe(
      'npm install --no-save --ignore-scripts --prefix "$RUNNER_TEMP/hb" harfbuzzjs@1.6.4',
    );
    const pkg = JSON.parse(read("package.json"));
    expect({ ...pkg.dependencies, ...pkg.devDependencies }).not.toHaveProperty("harfbuzzjs");
    // Installed outside the lockfile, so its files are hashed before it loads.
    const src = read("scripts/pmd-fidelity.ts");
    const check = src.indexOf("for (const [file, want] of Object.entries(HARFBUZZ_SHA256))");
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(src.indexOf("return (await import(spec)) as Hb;"));
    for (const f of ["index.mjs", "harfbuzz.js", "harfbuzz.wasm"])
      expect(src).toMatch(new RegExp(`"${f.replace(".", "\\.")}": "[0-9a-f]{64}"`));
  });

  it("reads the zoom back from a box on the 1/64 px grid at every step", () => {
    const m = /width:(\d+)px;height:1px/.exec(read("scripts/pmd-fidelity/draw.ts"));
    const px = Number(m?.[1]);
    for (const z of ZOOM_STEPS) {
      const units = px * z * 64;
      expect(Math.abs(units - Math.round(units))).toBeLessThan(1e-6);
    }
  });

  it("reads the repository and nothing else", () => {
    expect(job.permissions).toEqual({ contents: "read" });
    const checkout = job.steps.find((s) => s.uses?.startsWith("actions/checkout@"));
    expect(checkout?.with?.["persist-credentials"]).toBe(false);
    for (const s of job.steps) expect(JSON.stringify(s)).not.toContain("secrets.");
  });

  it("keeps the ADR's start and agreement tolerances", () => {
    expect(bounds.startPt).toBe(0.1);
    expect(bounds.agreementPt).toBe(0.005);
  });

  it("records each leg's bounds with what they were measured on, at desktop zoom steps", () => {
    for (const [leg, b] of Object.entries(bounds.legs)) {
      expect(LEGS as readonly string[]).toContain(leg);
      expect(b.a).toBeGreaterThanOrEqual(0);
      expect(b.k).toBeGreaterThanOrEqual(0);
      expect(b.measured.length).toBeGreaterThan(20);
      expect(b.browser).toMatch(/^(chromium|webkit) \d/);
      expect(b.steps.length).toBeGreaterThan(0);
      for (const z of b.steps) expect(ZOOM_STEPS.map(stepName)).toContain(z);
    }
  });

  it("checks every zoom step the desktop offers", () => {
    expect(ZOOM_STEPS[0]).toBe(ZOOM_MIN);
    expect(ZOOM_STEPS[ZOOM_STEPS.length - 1]).toBe(ZOOM_MAX);
    // WebView2's zoom levels in that range, also the common Windows scalings.
    for (const z of [2 / 3, 0.75, 1.25, 1.75]) expect(ZOOM_STEPS).toContain(z);
    // Every step keeps its own name in bounds.json.
    expect(new Set(ZOOM_STEPS.map(stepName)).size).toBe(ZOOM_STEPS.length);
    expect([...ZOOM_STEPS].sort((a, b) => a - b)).toEqual(ZOOM_STEPS);
  });

  it("has a golden count for every sample", () => {
    const golden = JSON.parse(read(GOLDEN_PATH));
    expect(Object.keys(golden).sort()).toEqual([...SAMPLES].sort());
    for (const g of Object.values(golden) as {
      runs: number;
      words: number;
      unverifiedFaces: number[];
    }[]) {
      expect(Array.isArray(g.unverifiedFaces)).toBe(true);
      expect(g.runs).toBeGreaterThan(0);
      expect(g.words).toBeGreaterThan(0);
    }
  });

  it("fails a leg that measured no words, even when it only measures", () => {
    const src = read("scripts/pmd-fidelity.ts");
    const guard = src.indexOf("console.error(`FAIL: no words were measured");
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(src.indexOf("if (!measure) {"));
  });

  it("fails starts and baselines on every leg, measuring or not", () => {
    const src = read("scripts/pmd-fidelity.ts");
    // The line that takes a step out, outside the measure branch.
    const out = src.indexOf("if (whole || r.failures.length || r.misses.length) stepOk = false;");
    expect(out).toBeGreaterThan(-1);
    expect(out).toBeLessThan(src.indexOf("if (!measure) {"));
    // And the default zoom must pass, also outside it, unless the probe finds
    // whole-pixel advances (the window refuses editing there, ADR-063 rule 6);
    // a leg with bounds fails on whole-pixel advances.
    const one = src.indexOf(
      'else if (!passing.includes(1) && zoomOneBad) problems.push("zoom 1 did not pass");',
    );
    expect(one).toBeGreaterThan(-1);
    expect(one).toBeLessThan(src.indexOf("if (!measure) {"));
    expect(src).toContain("if (wholePixel && !measure)");
    // Judged per page: a whole-pixel page takes its step out, and zoom 1 is
    // excused only when every zoom-1 page that is not whole-pixel passed.
    expect(src).toContain(
      "if (zoom === 1 && !whole && (r.failures.length || r.misses.length)) zoomOneBad = true;",
    );
  });

  it("skips only what reads the bounds file when it measures", () => {
    // Failed faces, missing glyphs, count drift and a distrusted face still fail.
    const src = read("scripts/pmd-fidelity.ts");
    const judged = src.slice(src.indexOf("if (!measure) {"), src.indexOf("if (problems.length) {"));
    expect(judged).toContain("no bounds are recorded");
    expect(judged).toContain("listed as passing and failed");
    expect(judged).not.toContain("glyphs missing");
    expect(src).not.toContain("if (measure) return;");
  });

  it("requires no leg while editing on the page is dark", () => {
    // Rule 7: an engine's fidelity leg (6a) joins REQUIRED_LEGS in its flip PR,
    // with its end-to-end leg (6b) in REQUIRED_6B_LEGS. No engine is flipped yet.
    expect(REQUIRED_LEGS).toEqual([]);
  });
});
