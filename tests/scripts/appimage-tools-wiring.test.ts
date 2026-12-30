import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  CLI_VERSION,
  checked,
  FROM_CLI,
  problemsAfterBuild,
  RUNTIME,
  stage,
  TOOLS,
} from "../../scripts/stage-appimage-tools.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (file: string) => readFileSync(path.join(ROOT, file));

/**
 * The programs that package the Linux AppImage are fetched by
 * scripts/stage-appimage-tools.mjs and compared with committed hashes (bound
 * item 8 of the #1949 entry in docs/security.md). The release runs that only on
 * a tag, so this file holds the wiring, and .github/workflows/release-trial.yml
 * runs the build itself on a pull request that changes it. Every finder throws,
 * so that deleting the step it looks for is not the change that passes.
 */

type Step = {
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  shell?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
  "continue-on-error"?: unknown;
};
type Leg = { platform: string; args: string; "node-target": string };
type Job = {
  steps: Step[];
  environment?: unknown;
  permissions?: unknown;
  "continue-on-error"?: unknown;
  strategy: { matrix: { include: Leg[] } };
};
type Workflow = { on: Record<string, unknown>; permissions?: unknown; jobs: Record<string, Job> };

const load = (file: string) => {
  const text = read(`.github/workflows/${file}`).toString("utf8");
  return { text, wf: parse(text) as Workflow };
};
const release = load("tauri-release.yml").wf.jobs["build-tauri"] as Job;
const trialFile = load("release-trial.yml");
const trial = trialFile.wf.jobs.build as Job;

function only(job: Job, what: string, pred: (s: Step) => boolean): Step {
  const found = job.steps.filter(pred);
  if (found.length !== 1) throw new Error(`expected one ${what} step, found ${found.length}`);
  return found[0] as Step;
}
const STAGE = "node scripts/stage-appimage-tools.mjs";
const VERIFY = `${STAGE} --verify`;
const byRun = (run: string) => (s: Step) => s.run === run;
const isTauriAction = (s: Step) => s.uses?.startsWith("tauri-apps/tauri-action@") ?? false;

describe("the AppImage tools are checked before the build and after it", () => {
  for (const [name, job] of Object.entries({ release, trial })) {
    it(`in the ${name} workflow`, () => {
      const stage = only(job, "staging", byRun(STAGE));
      const verify = only(job, "verify", byRun(VERIFY));
      const at = (s: Step) => job.steps.indexOf(s);
      const build = at(only(job, "tauri-action", isTauriAction));
      expect(at(stage)).toBeLessThan(build);
      expect(at(verify)).toBeGreaterThan(build);
      for (const step of [stage, verify]) {
        expect(step.if).toBe("matrix.platform == 'ubuntu-22.04'");
        expect(step["continue-on-error"]).toBeUndefined();
      }
      expect(job["continue-on-error"]).toBeUndefined();
    });
  }

  it("belong to the Tauri CLI version the release builds with", () => {
    // A new CLI may look for other files and download those itself. See the
    // script's header for how to follow it.
    const pkg = JSON.parse(read("package.json").toString("utf8"));
    expect(pkg.devDependencies["@tauri-apps/cli"]).toBe(CLI_VERSION);
  });

  it("come from versioned releases, each with a hash", () => {
    for (const tool of TOOLS) {
      expect(tool.sha256, tool.name).toMatch(/^[0-9a-f]{64}$/);
      expect(tool.url, tool.name).toMatch(/^https:\/\/github\.com\//);
      expect(tool.url, tool.name).not.toMatch(/continuous|\/latest\//);
    }
  });

  it("the committed runtime is the one the script expects", () => {
    expect(() => checked(RUNTIME, read(RUNTIME.path))).not.toThrow();
    // Git must not rewrite its line endings.
    expect(read(".gitattributes").toString("utf8")).toMatch(
      /^src-tauri\/appimage\/runtime-x86_64\s+binary$/m,
    );
  });
});

describe("stage-appimage-tools.mjs", () => {
  const bytes = Buffer.from("\x7fELF----AI\x02 a tool");
  const sha256 = createHash("sha256").update(bytes).digest("hex");

  it("refuses a file that is not the expected one", () => {
    expect(() => checked({ name: "t", sha256 }, Buffer.from("other"))).toThrow(/t: expected/);
    expect(checked({ name: "t", sha256 }, bytes)).toEqual(bytes);
  });

  describe("staging", () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(path.join(tmpdir(), "tandem-appimage-stage-"));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it("stores nothing when a download is not the expected file", async () => {
      const cache = path.join(dir, "cache");
      await expect(stage(ROOT, cache, async () => Buffer.from("other"))).rejects.toThrow(
        /expected sha256/,
      );
      expect(existsSync(cache)).toBe(false);
    });

    it("stores the checked tools, names the runtime and turns off the CLI's downloads", async () => {
      const before = TOOLS.map((tool) => tool.sha256);
      const get = async (url: string) => Buffer.from(url);
      for (const tool of TOOLS) {
        tool.sha256 = createHash("sha256").update(tool.url).digest("hex");
      }
      try {
        expect(await stage(ROOT, dir, get)).toEqual({
          LDAI_RUNTIME_FILE: path.join(ROOT, RUNTIME.path),
          TAURI_BUNDLER_TOOLS_GITHUB_MIRROR: "http://127.0.0.1:9",
        });
      } finally {
        TOOLS.forEach((tool, i) => {
          tool.sha256 = before[i] as string;
        });
      }
      for (const tool of TOOLS) {
        expect(readFileSync(path.join(dir, tool.cache), "utf8")).toBe(tool.url);
      }
    });
  });

  describe("after a build", () => {
    let root: string;
    const bundle = () => path.join(root, "src-tauri/target/release/bundle/appimage");
    const runtime = Buffer.alloc(100, 1);

    beforeEach(() => {
      root = mkdtempSync(path.join(tmpdir(), "tandem-appimage-tools-"));
      mkdirSync(path.join(bundle(), "tools"), { recursive: true });
      mkdirSync(path.join(root, path.dirname(RUNTIME.path)), { recursive: true });
      writeFileSync(path.join(root, RUNTIME.path), runtime);
      for (const name of FROM_CLI) writeFileSync(path.join(bundle(), "tools", name), "");
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    const image = (head: Buffer) =>
      writeFileSync(path.join(bundle(), "T.AppImage"), Buffer.concat([head, Buffer.from("app")]));

    it("names a tool nothing checked, and one that is missing or changed", () => {
      image(runtime);
      writeFileSync(path.join(bundle(), "tools", "new-tool"), "");
      writeFileSync(path.join(bundle(), "tools", "AppRun-x86_64"), "changed");
      expect(problemsAfterBuild(root)).toEqual([
        "the build fetched new-tool, which nothing checked",
        "AppRun-x86_64 is not the checked file",
        "linuxdeploy-07333c6-x86_64.AppImage is missing",
        "linuxdeploy-plugin-appimage.AppImage is missing",
      ]);
      // Tools the CLI never copied prove nothing about the build.
      rmSync(path.join(bundle(), "tools", FROM_CLI[0] as string));
      expect(problemsAfterBuild(root)).toContain(`${FROM_CLI[0]} is missing`);
    });

    it("allows the 16-byte digest in the runtime and no other difference", () => {
      const notTools = () => problemsAfterBuild(root).filter((p) => !p.includes("is missing"));
      image(runtime);
      expect(notTools()).toEqual([]);
      image(Buffer.concat([Buffer.alloc(16, 9), runtime.subarray(16)]));
      expect(notTools()).toEqual([]);
      const twoBytes = Buffer.from(runtime);
      twoBytes[0] = twoBytes[50] = 9;
      image(twoBytes);
      expect(notTools()).toEqual(["T.AppImage does not start with the committed runtime"]);
      image(Buffer.concat([Buffer.alloc(17, 9), runtime.subarray(17)]));
      expect(notTools()).toEqual(["T.AppImage does not start with the committed runtime"]);
      rmSync(path.join(bundle(), "T.AppImage"));
      expect(notTools()).toEqual(["expected one AppImage, found 0"]);
    });
  });
});

describe("release-trial.yml builds what the release builds, and can publish nothing", () => {
  const releaseAction = only(release, "tauri-action", isTauriAction);
  const trialAction = only(trial, "tauri-action", isTauriAction);

  it("holds no secret, no write token and no environment", () => {
    expect(trialFile.text).not.toMatch(/\bsecrets\b|github\.token|GITHUB_TOKEN:/);
    expect(trialFile.wf.permissions).toEqual({ contents: "read" });
    expect(trial.permissions).toBeUndefined();
    expect(trial.environment).toBeUndefined();
    expect(Object.keys(trialFile.wf.on)).toEqual(["pull_request"]);
    // Any of the action's upload inputs would show up here.
    expect(Object.keys(trialAction.with ?? {}).sort()).toEqual(["args", "tauriScript"]);
  });

  it("uses the release's action, Tauri command and Linux and Windows legs", () => {
    expect(trialAction.uses).toBe(releaseAction.uses);
    expect(trialAction.with?.args).toBe(releaseAction.with?.args);
    expect(trialAction.with?.tauriScript).toBe(releaseAction.with?.tauriScript);
    expect(trial.strategy.matrix.include).toEqual(
      release.strategy.matrix.include.filter((leg) => leg.platform !== "macos-latest"),
    );
    expect(trialAction.env?.TAURI_LINUX_AYATANA_APPINDICATOR).toBe(
      releaseAction.env?.TAURI_LINUX_AYATANA_APPINDICATOR,
    );
  });

  it("prepares the build with the release's own steps", () => {
    // Everything before the action that is not signing. A step added to the
    // release must be added to the trial, or named here with why it can't run.
    const NOT_IN_TRIAL = [
      "Refuse to sign outside tag builds",
      "Azure OIDC login",
      "Install dotnet sign CLI",
      "Inject bundle.windows.signCommand",
      "Validate updater signing key",
      "Validate Apple signing material",
      "Decode App Store Connect API key",
      // The Intel Mac's; its own trial job has it (mac-runners-wiring.test.ts).
      "Use the macOS 26 SDK",
    ];
    const before = (job: Job) =>
      job.steps.slice(0, job.steps.findIndex(isTauriAction)).filter((s) => s.name);
    const releaseSteps = before(release).filter((s) => !NOT_IN_TRIAL.includes(s.name as string));
    const trialSteps = before(trial).filter((s) => s.name !== "Make a throwaway updater key");
    expect(trialSteps.map((s) => s.name)).toEqual(releaseSteps.map((s) => s.name));
    releaseSteps.forEach((step, i) => {
      expect(trialSteps[i]?.uses, step.name).toBe(step.uses);
      expect(trialSteps[i]?.if, step.name).toBe(step.if);
      // Comments inside a script differ; what runs does not.
      const code = (run = "") => run.replace(/^\s*#.*\n/gm, "");
      expect(code(trialSteps[i]?.run), step.name).toBe(code(step.run));
    });
  });
});
