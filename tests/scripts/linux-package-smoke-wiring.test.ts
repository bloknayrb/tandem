import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * The Linux tray library and the package smoke that proves it resolves.
 *
 * The `.deb` says `Depends: libappindicator3-1`. tauri-cli injects that entry
 * (`tauri_config_to_bundle_settings`, crates/tauri-cli/src/interface/rust.rs),
 * and config can append to it but never remove it. Debian 12 and 13 have no
 * real `libappindicator3-1`. The `.deb` installs there anyway because
 * `libayatana-appindicator3-1` declares `Provides: libappindicator3-1 (= 12.10)`
 * — measured 2026-11-06 on ubuntu:22.04, ubuntu:24.04, debian:12, debian:13
 * and debian:sid. On Ubuntu the real package exists and is what apt installs.
 *
 * Why the ayatana dependency is NOT the fix, and why the env var below pins
 * libappindicator: the in-app updater applies a `.deb` with `dpkg -i`
 * (tauri-plugin-updater 2.14.0, `src/updater.rs:1336`), which resolves no
 * dependencies. Every existing Ubuntu install holds the real
 * `libappindicator3-1`, and ayatana `Conflicts` with it. Measured: a `.deb`
 * whose only change is `Depends: libayatana-appindicator3-1`, applied with
 * `dpkg -i` over 0.30.0, leaves tandem `iU` (unconfigured), and apt then
 * refuses every operation until `--fix-broken`. Unset, tauri-cli prefers
 * ayatana whenever its pkg-config file is present, so a runner image that
 * gained `libayatana-appindicator3-dev` would cause that silently.
 *
 * `tauri-release.yml` runs only on tags, so this file is the only PR-time
 * guard (the ADR-051 case). Every finder throws, per release-signing-gates:
 * a finder returning `undefined` makes deleting the step the one change that
 * passes.
 */

type Step = {
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  env?: Record<string, unknown>;
  with?: Record<string, unknown>;
};
type Job = {
  steps: Step[];
  strategy?: { matrix?: { include?: { platform: string; args: string }[] } };
};

const workflow = parse(
  readFileSync(path.join(ROOT, ".github/workflows/tauri-release.yml"), "utf-8"),
) as { jobs: Record<string, Job> };

const buildJob = workflow.jobs["build-tauri"];
if (!buildJob) throw new Error("tauri-release.yml: no `build-tauri` job");

function onlyStep(what: string, pred: (s: Step) => boolean): Step {
  const found = buildJob.steps.filter(pred);
  if (found.length !== 1) {
    throw new Error(`tauri-release.yml: expected exactly one ${what} step, found ${found.length}`);
  }
  return found[0] as Step;
}

const runIncludes = (marker: string) => (s: Step) =>
  typeof s.run === "string" && s.run.includes(marker);

const smokeScriptPath = path.join(ROOT, "scripts/smoke/linux-package-smoke.sh");
const soundSmokePath = path.join(ROOT, "scripts/smoke/appimage-sound-smoke.sh");
const harnessPath = path.join(ROOT, "scripts/smoke/ubuntu-harness.sh");
const distrosPath = path.join(ROOT, "scripts/smoke/linux-distros.sh");
const smokeScript = readFileSync(smokeScriptPath, "utf-8");

describe("Linux tray library choice (tauri-cli's injected dependency)", () => {
  const tauriAction = onlyStep(
    "tauri-action",
    (s) => typeof s.uses === "string" && s.uses.startsWith("tauri-apps/tauri-action@"),
  );
  // Located by a package this file does not assert about.
  const install = onlyStep("Linux dependency install", runIncludes("libwebkit2gtk-4.1-dev"));

  it('pins TAURI_LINUX_AYATANA_APPINDICATOR to "false" on the tauri-action step', () => {
    // "false" is not a documented value: tauri-cli treats "true"/"1" as
    // ayatana and ANY other set value as "force libappindicator, fail the build
    // if appindicator3-0.1.pc is missing". Unset means "prefer ayatana".
    expect(tauriAction.env?.TAURI_LINUX_AYATANA_APPINDICATOR).toBe("false");
  });

  it("installs the libappindicator -dev package and not the ayatana one", () => {
    const line = (install.run as string)
      .split("\n")
      .find((l) => /^\s*sudo apt-get install\b/.test(l));
    if (!line) throw new Error("no `sudo apt-get install` line in the Linux dependency step");
    const pkgs = line.trim().split(/\s+/);
    // Required: with the env var "false", tauri-cli `expect`s this .pc.
    expect(pkgs).toContain("libappindicator3-dev");
    // Belt and braces: with both present, any future drop of the env var flips
    // the package to ayatana with no error.
    expect(pkgs).not.toContain("libayatana-appindicator3-dev");
  });
});

const smoke = onlyStep("package smoke", runIncludes("linux-package-smoke.sh"));
// Anchored whole lines in the step's own body, so a comment cannot satisfy it.
const releaseLegs = [...(smoke.run as string).matchAll(/^\s*run_smoke\s+(\S+)\s+(\S+)\s*$/gm)].map(
  (m) => `${m[1]} ${m[2]}`,
);

describe("Linux package smoke wiring", () => {
  const run = smoke.run as string;

  it("runs the .deb on Ubuntu LTS and Debian, and the .rpm on Fedora", () => {
    expect(releaseLegs).toEqual([
      "deb ubuntu:22.04",
      "deb ubuntu:24.04",
      "deb debian:12",
      "deb debian:13",
      "rpm fedora:44",
      "appimage ubuntu:22.04",
    ]);
  });

  it("reads docker's own failure (125) as an environment fault, not a defect", () => {
    expect(run).toMatch(/^\s*125\)\s*echo "::warning::/m);
    expect(run).toMatch(/^\s*3\)\s*echo "::warning::/m);
  });
});

/**
 * Sound in the AppImage (#2575). WebKitGTK loads GStreamer plugins by name, so a
 * build without them is silent and says nothing. Three pieces only work
 * together, and each fails quietly alone: the flag without the staged folder
 * bundles every plugin on the runner, the folder without the flag is ignored.
 */
describe("AppImage sound plugins", () => {
  const OVERLAY = "src-tauri/tauri.appimage-media.conf.json";
  const isTauriAction = (s: Step) =>
    typeof s.uses === "string" && s.uses.startsWith("tauri-apps/tauri-action@");
  const stage = onlyStep("GStreamer staging", runIncludes("stage-gstreamer-plugins.sh"));

  it("bundles them on the Linux leg and on no other", () => {
    const legs = buildJob.strategy?.matrix?.include ?? [];
    expect(legs.filter((l) => l.args.includes(OVERLAY)).map((l) => l.platform)).toEqual([
      "ubuntu-22.04",
    ]);
    expect(legs.find((l) => l.platform === "ubuntu-22.04")?.args).toBe(`--config ${OVERLAY}`);
    expect(onlyStep("tauri-action", isTauriAction).with?.args).toBe("${{ matrix.args }}");
    const overlay = JSON.parse(readFileSync(path.join(ROOT, OVERLAY), "utf-8"));
    expect(overlay.bundle.linux.appimage.bundleMediaFramework).toBe(true);
    // The overlay is merged over the main config: it may add nothing else.
    expect(Object.keys(overlay).sort()).toEqual(["$schema", "bundle"]);
    expect(Object.keys(overlay.bundle)).toEqual(["linux"]);
    expect(Object.keys(overlay.bundle.linux)).toEqual(["appimage"]);
  });

  it("stages the chosen plugins before the build reads them", () => {
    expect(stage.if).toBe("matrix.platform == 'ubuntu-22.04'");
    const run = stage.run as string;
    const dest = run.match(/stage-gstreamer-plugins\.sh "([^"]+)"/)?.[1];
    expect(dest).toBeTruthy();
    expect(run).toContain(`echo "GSTREAMER_PLUGINS_DIR=${dest}" >> "$GITHUB_ENV"`);
    const steps = buildJob.steps;
    expect(steps.indexOf(stage)).toBeLessThan(steps.findIndex(isTauriAction));
  });

  // Bash only: the staging script runs on the Linux leg.
  it.skipIf(process.platform === "win32")("fails when a plugin is not there", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tandem-gst-"));
    try {
      const script = path.join(ROOT, "scripts/stage-gstreamer-plugins.sh");
      const plugins = readFileSync(script, "utf-8")
        .match(/^PLUGINS="([^"]+)"$/m)?.[1]
        .split(" ") as string[];
      const src = path.join(dir, "src");
      mkdirSync(src);
      for (const p of plugins) writeFileSync(path.join(src, `libgst${p}.so`), "");
      const stageInto = (dest: string) =>
        spawnSync("bash", [script, path.join(dir, dest)], {
          encoding: "utf-8",
          env: { ...process.env, GSTREAMER_SYSTEM_PLUGINS: src },
        });
      expect(stageInto("all").status).toBe(0);
      expect(readdirSync(path.join(dir, "all"))).toHaveLength(plugins.length);
      rmSync(path.join(src, "libgstpulseaudio.so"));
      const short = stageInto("short");
      expect(short.status).toBe(1);
      expect(short.stderr).toContain(": pulseaudio (");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("linux-package-smoke.sh", () => {
  it("parses (it only ever runs on a tag build)", () => {
    for (const script of [smokeScriptPath, soundSmokePath, harnessPath, distrosPath]) {
      const r = spawnSync("bash", ["-n", script], { encoding: "utf-8" });
      expect(r.error).toBeUndefined();
      expect(r.stderr).toBe("");
      expect(r.status).toBe(0);
    }
  });

  it("checks the four sonames libappindicator-sys dlopens, in its order", () => {
    const m = smokeScript.match(/^TRAY_SONAMES="([^"]+)"$/m);
    if (!m) throw new Error("TRAY_SONAMES not found in linux-package-smoke.sh");
    expect(m[1].split(" ")).toEqual([
      "libayatana-appindicator3.so.1",
      "libappindicator3.so.1",
      "libayatana-appindicator3.so",
      "libappindicator3.so",
    ]);
  });

  it("is tied to the libappindicator-sys version that list was copied from", () => {
    // The list above is 0.10.0's (backcompat on). A bump must revisit it.
    const lock = readFileSync(path.join(ROOT, "src-tauri/Cargo.lock"), "utf-8");
    const m = lock.match(/^name = "libappindicator-sys"\nversion = "([^"]+)"$/m);
    if (!m) throw new Error("libappindicator-sys not found in src-tauri/Cargo.lock");
    expect(m[1]).toBe("0.10.0");
  });

  it("checks the tray library after install and before uninstall", () => {
    const at = (marker: string) => {
      const i = smokeScript.indexOf(marker);
      if (i < 0) throw new Error(`'${marker}' not found in linux-package-smoke.sh`);
      return i;
    };
    const tray = at("=== [4b] tray library");
    expect(tray).toBeGreaterThan(at("=== [2] install ==="));
    expect(tray).toBeLessThan(at("=== [7] uninstall ==="));
  });

  it("never exits with the defect count, which at three would read as a harness fault", () => {
    const run = (n: number) =>
      spawnSync("bash", ["-c", `. ./ubuntu-harness.sh; FAILURES=${n}; finish`], {
        cwd: path.dirname(harnessPath),
      }).status;
    expect([0, 1, 2, 3, 125].map(run)).toEqual([0, 1, 1, 1, 1]);
    for (const script of [smokeScript, readFileSync(soundSmokePath, "utf-8")]) {
      expect(script.trimEnd().split("\n").at(-1)).toBe("finish");
      expect(script).not.toMatch(/exit "?\$FAILURES/);
    }
  });

  it("makes an unreachable apt mirror an environment fault", () => {
    // Without Error-Mode=any, apt-get update exits 0 with every index failed.
    const harness = readFileSync(harnessPath, "utf-8");
    expect(harness).toMatch(/^\s*apt-get update\b.*-o APT::Update::Error-Mode=any/m);
    expect(harness).toMatch(/envfail "apt-get update failed/);
    for (const script of [smokeScript, readFileSync(soundSmokePath, "utf-8")]) {
      expect(script).toMatch(/^\. "\$\(dirname "\$0"\)\/ubuntu-harness\.sh"$/m);
      expect(script).toMatch(/^\s*apt_refresh$/m);
      expect(script).not.toMatch(/apt-get update/);
    }
  });
});

/**
 * The longer list: every distribution we support or soon will, on a pull request
 * that touches the build and every week on the published packages.
 */
describe("linux-distros.sh and the workflows that run it", () => {
  const LIST = path.join(ROOT, "scripts/smoke/linux-distros.txt");
  const rows = readFileSync(LIST, "utf-8")
    .split("\n")
    .filter((line) => line && !line.startsWith("#"));
  const load = (file: string) =>
    parse(readFileSync(path.join(ROOT, ".github/workflows", file), "utf-8")) as {
      on: Record<string, unknown>;
      permissions: unknown;
      jobs: Record<string, Job & { permissions?: unknown }>;
    };

  it("lists the release's own distributions, and newer and moving ones of each family", () => {
    for (const row of rows) {
      expect(row).toMatch(/^(deb|rpm) [a-z]+(\/[a-z]+)?(:[a-z0-9.]+)?( moving)?$/);
    }
    const packages = releaseLegs.filter((leg) => !leg.startsWith("appimage "));
    expect(rows).toEqual(expect.arrayContaining(packages));
    for (const family of ["ubuntu", "debian", "fedora", "opensuse"]) {
      expect(rows.some((r) => r.includes(` ${family}`) && r.endsWith(" moving"))).toBe(true);
    }
  });

  it("runs on a pull request and every week", () => {
    const trial = load("release-trial.yml").jobs["linux-distros"] as Job;
    const weekly = load("linux-distro-check.yml");
    expect(weekly.on.schedule).toBeTruthy();
    for (const job of [trial, weekly.jobs.try as Job]) {
      expect(
        job.steps.filter((s) => s.run?.includes("bash scripts/smoke/linux-distros.sh ")),
      ).toHaveLength(1);
    }
  });

  it("keeps the containers away from the job that can write", () => {
    const { permissions, jobs } = load("linux-distro-check.yml");
    expect(permissions).toEqual({ contents: "read" });
    expect(Object.keys(jobs)).toEqual(["try", "report"]);
    expect(jobs.try?.permissions).toBeUndefined();
    expect(jobs.report?.permissions).toEqual({ issues: "write" });
    // No checkout and no container: only the filtered result lines reach it.
    expect(jobs.report?.steps.map((s) => s.uses)).toEqual([undefined]);
    expect(jobs.report?.steps[0]?.run).not.toMatch(/docker|\$\{\{/);
    const withToken = jobs.try?.steps.filter((s) => s.env && "GH_TOKEN" in s.env);
    expect(withToken?.map((s) => s.name)).toEqual(["Download the newest release's packages"]);
  });

  // Bash only: both scripts run on Linux runners. `docker` and `gh` are stand-ins.
  describe.skipIf(process.platform === "win32")("with a pretend docker", () => {
    const withTools = (tools: Record<string, string>, use: (dir: string) => void) => {
      const dir = mkdtempSync(path.join(tmpdir(), "tandem-distros-"));
      try {
        for (const [name, body] of Object.entries(tools)) {
          writeFileSync(path.join(dir, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
        }
        use(dir);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const env = (dir: string, over: Record<string, string> = {}) => ({
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      RETRY_DELAY: "0",
      ...over,
    });

    it("names the missing libraries, and tells a broken package from a broken network", () => {
      const docker = `case "$*" in
        *new:1*) printf '\\tlibssl.so.3 => not found\\n\\tlibm.so.6 => /lib/libm.so.6\\n::error::x\\n  ::error::y\\na ##[error]b ##[error]c\\n'; exit 1 ;;
        *down:1*) exit 3 ;;
        *flaky:1*) [ -e "$(dirname "$0")/tried" ] || { touch "$(dirname "$0")/tried"; exit 1; } ;;
      esac`;
      withTools({ docker }, (dir) => {
        const list = path.join(dir, "list");
        const images = ["old:1", "new:1", "down:1 moving", "flaky:1"];
        writeFileSync(list, `# a comment\n${images.map((i) => `deb ${i}\n`).join("")}`);
        const results = path.join(dir, "results");
        const script = path.join(ROOT, "scripts/smoke/linux-distros.sh");
        const r = spawnSync("bash", [script, dir, results, list], {
          encoding: "utf-8",
          env: env(dir),
        });
        expect(r.stderr).toBe("");
        expect(r.status).toBe(0);
        expect(readFileSync(results, "utf-8").trim().split("\n")).toEqual([
          "ok deb old:1 fixed",
          "failed deb new:1 fixed libssl.so.3",
          "unchecked deb down:1 moving",
          "ok deb flaky:1 fixed",
        ]);
        // A container can't hand the runner a command: it skips spaces before `::`, and
        // finds `##[` anywhere.
        expect(r.stdout).toContain("::error::y");
        expect(r.stdout).not.toMatch(/^\s*::error::|##\[/m);
      });
    });

    it("reports only lines of the expected shape, once as an issue and then as comments", () => {
      const gh = `case "$*" in *creator=*) echo "$OPEN" ;; *) printf '%s\\n' "$@" ;; esac`;
      const script = load("linux-distro-check.yml").jobs.report?.steps[0]?.run as string;
      withTools({ gh }, (dir) => {
        const report = (results: string, open = "") =>
          spawnSync("bash", ["-eo", "pipefail", "-c", script], {
            encoding: "utf-8",
            env: env(dir, {
              GITHUB_REPOSITORY: "o/r",
              TAG: "v1.0.0",
              RUN_URL: "https://run",
              RESULTS: results,
              OPEN: open,
            }),
          });
        const failed =
          "ok deb a:1 fixed\nfailed deb b:1 fixed libssl.so.3 libxdo.so.3\n" +
          "failed rpm c/d moving\nfailed rpm e:1 fixed `@someone`";
        const first = report(failed);
        expect(first.status).toBe(0);
        expect(first.stdout).toContain("repos/o/r/issues\n");
        expect(first.stdout).toContain("- b:1, the .deb: missing libssl.so.3, libxdo.so.3\n");
        expect(first.stdout).toContain("- c/d, the .rpm: doesn't install or load\n");
        expect(first.stdout).not.toContain("someone");
        expect(report(failed, "12").stdout).toContain("repos/o/r/issues/12/comments\n");
        const clean = report("ok deb a:1 fixed\nunchecked deb b:1 fixed");
        expect(clean.status).toBe(0);
        expect(clean.stdout).not.toContain("repos/");
      });
    });
  });
});
