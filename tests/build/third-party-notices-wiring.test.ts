/**
 * Pins where scripts/third-party-notices/generate.mjs is wired in, so the
 * notices cannot silently stop shipping.
 *
 * WHAT THIS IS: the cross-file couplings. The generator itself fails the build
 * when the notices would be empty, partial or stale (see its header), and
 * `verify-pack` / `verify-desktop` check the shipped result in CI. What none of
 * those can see is the generator not being RUN, or its output not being SHIPPED
 * — a build script, `files` entry, Tauri resource or workflow step quietly
 * dropped. Each assertion here is one of those links.
 *
 * Workflow steps are found by their `run` value in the PARSED file, never by
 * name or substring, for the reasons acceptance-harness-wiring.test.ts gives: a
 * commented-out step must not exist, and `if:` / `continue-on-error` must not be
 * able to neuter one.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { uncoveredOverlaySettings } from "../../scripts/third-party-notices/config-overlays.mjs";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
  );

const GEN = "node scripts/third-party-notices/generate.mjs";

type Step = { run?: string; uses?: string; if?: unknown; "continue-on-error"?: unknown };
type Job = { steps: Step[]; "continue-on-error"?: unknown; if?: unknown };
const workflow = (p: string) => parse(read(p)) as { jobs: Record<string, Job> };

function stepIndex(job: Job, pred: (s: Step) => boolean): number {
  return job.steps.findIndex(pred);
}

function expectUnconditional(job: Job, step: Step) {
  expect(step.if).toBeUndefined();
  expect(step["continue-on-error"]).toBeUndefined();
  expect(job["continue-on-error"]).toBeUndefined();
}

describe("npm tarball", () => {
  const pkg = JSON.parse(read("package.json")) as {
    scripts: Record<string, string>;
    files: string[];
  };

  it("`build` generates the notices as its LAST step, after every bundle exists", () => {
    expect(
      pkg.scripts.build.endsWith(`&& tsup && node scripts/codex-acp/copy.mjs && ${GEN} npm`),
    ).toBe(true);
  });

  it("`files` ships dist/ and excludes the build-only notices inputs", () => {
    expect(pkg.files).toContain("dist/");
    expect(pkg.files).toContain("!dist/.third-party");
    expect(pkg.files).toContain("!dist/desktop");
  });

  it("CI `check-static` verifies the tarball contents after the build", () => {
    const check = workflow(".github/workflows/ci.yml").jobs["check-static"];
    const build = stepIndex(check, (s) => s.run === "npm run build");
    const verify = stepIndex(check, (s) => s.run === `${GEN} verify-pack`);
    expect(build).toBeGreaterThanOrEqual(0);
    expect(verify).toBeGreaterThan(build);
    expectUnconditional(check, check.steps[verify]);
  });

  it("CI `check-static` runs the desktop crate checks for every release target, on every PR", () => {
    // Desktop mode otherwise first runs inside the tag-triggered release matrix.
    const check = workflow(".github/workflows/ci.yml").jobs["check-static"];
    const crates = stepIndex(check, (s) => s.run === `${GEN} check-crates`);
    expect(crates).toBeGreaterThanOrEqual(0);
    expectUnconditional(check, check.steps[crates]);
  });
});

// No pin on tsup's `sourcemap: true`: the generator refuses any dist bundle
// without an index.js.map, at build time, which is stronger than a config read.
describe("bundle traces", () => {
  it("client CSS pulls nothing from node_modules by @import or url(), which the trace cannot see", () => {
    // A JS import of a package's CSS shows up in the chunk trace; a CSS
    // `@import` does not (verified in a scratch Vite 8 build), and the
    // generator accepts assets/*.css without a trace on the strength of this.
    const files = [
      join(ROOT, "index.html"),
      ...walk(join(ROOT, "src", "client")).filter((f) => /\.(css|svelte|html)$/.test(f)),
    ];
    expect(files.length).toBeGreaterThan(10);
    const offenders: string[] = [];
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      for (const m of text.matchAll(/@import\s+(?:url\()?\s*["']?([^"')\s;]+)/g)) {
        if (!/^\.\.?\//.test(m[1]) || m[1].includes("node_modules"))
          offenders.push(`${f}: ${m[0]}`);
      }
      // Any other route in (a <link href> in index.html or <svelte:head>) names
      // node_modules too; nothing in client markup or styles has reason to.
      if (text.includes("node_modules")) offenders.push(`${f}: mentions node_modules`);
    }
    expect(offenders).toEqual([]);
  });

  it("the Vite client build carries the trace plugin, writing after the files land", () => {
    const vite = read("vite.config.ts");
    expect(vite).toMatch(/const trace = thirdPartyTrace\(\)/);
    expect(vite).toMatch(/^ {2}plugins:\s*\[[^\]]*\btrace\.main\b/m);
    expect(vite).toMatch(/writeBundle\(/);
    // A web worker is bundled apart, and its packages would go unlisted.
    expect(vite).toMatch(/worker:\s*\{\s*plugins:[^}]*\btrace\.worker\(\)/);
  });
});

describe("desktop bundle", () => {
  const conf = JSON.parse(read("src-tauri/tauri.conf.json")) as {
    build: { beforeBuildCommand: string };
    bundle: { resources: Record<string, string> };
  };

  it("beforeBuildCommand runs desktop mode after the npm build", () => {
    expect(conf.build.beforeBuildCommand).toBe(`npm run build && ${GEN} desktop`);
  });

  it("ships the desktop notices as a bundle resource", () => {
    expect(conf.bundle.resources["../dist/desktop/THIRD_PARTY_NOTICES.txt"]).toBe(
      "THIRD_PARTY_NOTICES.txt",
    );
  });

  it("rust-test stubs the resource, since tauri_build refuses a missing one", () => {
    const job = workflow(".github/workflows/ci.yml").jobs["rust-test"];
    const stub = job.steps.find((s) =>
      s.run?.includes("touch dist/desktop/THIRD_PARTY_NOTICES.txt"),
    );
    const test = stepIndex(job, (s) => s.run?.startsWith("cargo test") ?? false);
    expect(stub).toBeDefined();
    expect(job.steps.indexOf(stub as Step)).toBeLessThan(test);
  });

  it("the release matrix verifies the bundled file after tauri-action", () => {
    const wf = workflow(".github/workflows/tauri-release.yml");
    const [name, job] = Object.entries(wf.jobs).find(([, j]) =>
      j.steps?.some((s) => s.uses?.startsWith("tauri-apps/tauri-action@")),
    ) as [string, Job];
    expect(name).toBeTruthy();
    const action = stepIndex(job, (s) => s.uses?.startsWith("tauri-apps/tauri-action@") ?? false);
    const verify = stepIndex(
      job,
      (s) => s.run === `${GEN} verify-desktop --target \${{ matrix.node-target }}`,
    );
    expect(verify).toBeGreaterThan(action);
    expectUnconditional(job, job.steps[verify]);
  });

  it("the generator's RELEASE_TRIPLES are exactly the release matrix's targets", () => {
    // The cargo "unused override" and stale reviewed-licence checks exempt
    // crates only another release target links; a drifted list would either
    // exempt a dead override or fail a live one.
    const wf = workflow(".github/workflows/tauri-release.yml") as unknown as {
      jobs: Record<
        string,
        { strategy?: { matrix?: { include?: Array<{ "node-target"?: string }> } } }
      >;
    };
    const matrix = Object.values(wf.jobs)
      .flatMap((j) => j.strategy?.matrix?.include ?? [])
      .map((e) => e["node-target"])
      .filter((t): t is string => typeof t === "string");
    const src = read("scripts/third-party-notices/generate.mjs");
    const block = /const RELEASE_TRIPLES = \[([^\]]*)\]/.exec(src)?.[1] ?? "";
    const listed = [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    expect(matrix.length).toBeGreaterThan(0);
    expect([...listed].sort()).toEqual([...new Set(matrix)].sort());
  });

  it("accepts the AppImage's config overlay, and no overlay that ships something unnamed", () => {
    // The generator runs inside the release build only, so a config it refuses
    // would fail the Linux leg on the tag and nowhere sooner.
    const overlay = JSON.parse(read("src-tauri/tauri.appimage-media.conf.json"));
    expect(uncoveredOverlaySettings(overlay)).toEqual([]);

    const files = { "/usr/lib/x.so": "x.so" };
    expect(
      uncoveredOverlaySettings({
        build: { features: ["x"] },
        bundle: { resources: { "../y": "y" }, linux: { appimage: { files }, deb: { files } } },
      }),
    ).toEqual([
      "build.features.0",
      "bundle.resources.../y",
      "bundle.linux.appimage.files./usr/lib/x.so",
      "bundle.linux.deb.files./usr/lib/x.so",
    ]);

    // A copyright file's name is no cover for another file.
    const name = "/usr/share/doc/x/copyright";
    const appimage = { files: { [name]: "/vendored/x.so" } };
    expect(uncoveredOverlaySettings({ bundle: { linux: { appimage } } })).toEqual([
      `bundle.linux.appimage.files.${name}`,
    ]);
  });

  it("no release leg passes cargo features, which the crate walk would not see", () => {
    // walkCrates resolves default features only; a `--features` in the matrix
    // `args` would link crates the notices never list.
    const wf = workflow(".github/workflows/tauri-release.yml") as unknown as {
      jobs: Record<string, { strategy?: { matrix?: { include?: Array<{ args?: string }> } } }>;
    };
    const args = Object.values(wf.jobs).flatMap((j) =>
      (j.strategy?.matrix?.include ?? []).map((e) => e.args ?? ""),
    );
    expect(args.length).toBeGreaterThan(0);
    // --config / -c merges extra Tauri config the generator does not read. One is
    // allowed: the AppImage's sound plugins (#2575), which the generator's Linux
    // text names, and whose keys linux-package-smoke-wiring.test.ts pins.
    const known = "--config src-tauri/tauri.appimage-media.conf.json";
    for (const a of args.map((arg) => (arg === known ? "" : arg))) {
      expect(a).not.toMatch(/--features|--all-features|(^|\s)-F|--config|(^|\s)-c/);
    }
    // ...and tauri-action passes exactly those args, nothing added.
    const [, job] = Object.entries(
      workflow(".github/workflows/tauri-release.yml").jobs as Record<string, Job>,
    ).find(([, j]) => j.steps?.some((s) => s.uses?.startsWith("tauri-apps/tauri-action@"))) as [
      string,
      Job,
    ];
    const action = job.steps.find((s) => s.uses?.startsWith("tauri-apps/tauri-action@")) as Step & {
      with?: { args?: string };
    };
    expect(action.with?.args).toBe("${{ matrix.args }}");
    // The other route to features: tauri.conf.json's build.features (the
    // generator refuses it too, at build time).
    expect(
      (JSON.parse(read("src-tauri/tauri.conf.json")) as { build: { features?: unknown } }).build
        .features,
    ).toBeUndefined();
  });

  it("the sidecar download extracts Node's LICENSE, which desktop mode requires", () => {
    const dl = read("scripts/download-node-sidecar.mjs");
    expect(dl).toContain("node-sidecar-${targetTriple}.LICENSE");
    expect(dl).toMatch(/--strip-components=1 "\$\{prefix\}\/LICENSE"/);
  });
});
