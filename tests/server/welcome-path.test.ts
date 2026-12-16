/**
 * One welcome document, one resolver (#2605).
 *
 * The first-run auto-open (`src/server/index.ts`) opened
 * `<TANDEM_DATA_DIR>/sample/welcome.md`, while Settings' "Replay tutorial"
 * force-opened `/api/info`'s `welcomePath`, which was the bundled resource
 * copy. On the desktop app (the only place `TANDEM_DATA_DIR` is set) Replay
 * therefore opened a second welcome tab, writable, inside Tandem's install
 * folder. Dev and CI leave the variable unset, which collapses the two paths
 * into one and hides the split.
 *
 * The class is "two places compute the welcome path". So beyond the resolver's
 * own behaviour, this file scans `src/server` and allows a `sample/welcome.md`
 * path literal only in the resolver module, plus two named exceptions that are
 * never opened, and requires both consumers to call the resolver.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import path, { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findRepoFile } from "../../src/server/mcp/server.js";
import {
  packageWelcomeSamplePath,
  resolveWelcomeSamplePath,
} from "../../src/server/sample-path.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SERVER_DIR = join(REPO_ROOT, "src", "server");

describe("resolveWelcomeSamplePath", () => {
  const original = process.env.TANDEM_DATA_DIR;

  beforeEach(() => {
    delete process.env.TANDEM_DATA_DIR;
  });
  afterEach(() => {
    if (original === undefined) delete process.env.TANDEM_DATA_DIR;
    else process.env.TANDEM_DATA_DIR = original;
  });

  it("is the app-data copy when TANDEM_DATA_DIR is set, never the bundled resource copy", () => {
    const dataDir = join(REPO_ROOT, "test-app-data-2605");
    process.env.TANDEM_DATA_DIR = dataDir;

    const resolved = resolveWelcomeSamplePath();
    expect(resolved).toBe(join(dataDir, "sample", "welcome.md"));

    const bundled = findRepoFile(join(SERVER_DIR, "mcp"), "sample/welcome.md");
    expect(bundled).toBeDefined();
    expect(resolved).not.toBe(bundled);
  });

  it("trims TANDEM_DATA_DIR", () => {
    const dataDir = join(REPO_ROOT, "test-app-data-2605");
    process.env.TANDEM_DATA_DIR = `  ${dataDir}  `;
    expect(resolveWelcomeSamplePath()).toBe(join(dataDir, "sample", "welcome.md"));
  });

  it("falls back to the package root when TANDEM_DATA_DIR is unset or blank", () => {
    const expected = join(REPO_ROOT, "sample", "welcome.md");
    expect(resolveWelcomeSamplePath()).toBe(expected);
    process.env.TANDEM_DATA_DIR = "   ";
    expect(resolveWelcomeSamplePath()).toBe(expected);
  });

  it("packageWelcomeSamplePath is the package root's copy, whatever TANDEM_DATA_DIR says", () => {
    const expected = join(REPO_ROOT, "sample", "welcome.md");
    expect(packageWelcomeSamplePath()).toBe(expected);
    process.env.TANDEM_DATA_DIR = join(REPO_ROOT, "test-app-data-2605");
    expect(packageWelcomeSamplePath()).toBe(expected);
  });
});

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listTsFiles(full));
    else if (/\.(ts|mts|cts)$/.test(name)) out.push(full);
  }
  return out;
}

/** Drop line and block comments so prose naming the file is not counted. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

/**
 * A whole string literal that IS the welcome path (`"sample/welcome.md"`), or
 * a join of `"sample"` and `"welcome.md"` as separate arguments. A longer
 * message that merely mentions the file is not a path argument.
 */
const WELCOME_PATH_LITERAL =
  /(["'`])sample[/\\]welcome\.md\1|(["'`])sample\2\s*,\s*(["'`])welcome\.md\3/;

/**
 * Exceptions, each a file and the exact source text of the occurrence. Neither
 * names a document Tandem opens.
 */
const ALLOWED: ReadonlyArray<{ file: string; snippet: string; why: string }> = [
  {
    file: "src/server/sample-path.ts",
    snippet: 'path.join(base, "sample", "welcome.md")',
    why: "the resolver itself",
  },
  {
    file: "src/server/mcp/tutorial-annotations.ts",
    snippet: 'filePath.endsWith(path.join("sample", "welcome.md"))',
    why: "injectTutorialSeedsIfWelcome's suffix test, which matches either copy",
  },
  {
    file: "src/server/mcp/server.ts",
    snippet: 'findRepoFile(__dirname, "sample/welcome.md")',
    why: "BUNDLED_WELCOME_PATH, used only for the drift-nudge exclusion list",
  },
];

describe("the welcome path has one source (#2605)", () => {
  it("names sample/welcome.md as a path only in the resolver and the listed exceptions", () => {
    const offenders: string[] = [];
    const seen = new Set<string>();
    for (const file of listTsFiles(SERVER_DIR)) {
      const rel = path.relative(REPO_ROOT, file).replace(/\\/g, "/");
      const src = stripComments(readFileSync(file, "utf8"));
      for (const line of src.split("\n")) {
        if (!WELCOME_PATH_LITERAL.test(line)) continue;
        const allowed = ALLOWED.find((a) => a.file === rel && line.includes(a.snippet));
        if (allowed) seen.add(`${allowed.file}|${allowed.snippet}`);
        else offenders.push(`${rel}: ${line.trim()}`);
      }
    }
    expect(offenders).toEqual([]);
    // A stale allowlist row would hide where the code moved to.
    expect([...seen].sort()).toEqual(ALLOWED.map((a) => `${a.file}|${a.snippet}`).sort());
  });

  it("the first-run auto-open and /api/info's welcomePath both call the resolver", () => {
    const index = readFileSync(join(SERVER_DIR, "index.ts"), "utf8");
    expect(index).toMatch(/const samplePath = resolveWelcomeSamplePath\(\);/);
    expect(index).toMatch(/openFromDisk\(samplePath\)/);

    const server = readFileSync(join(SERVER_DIR, "mcp", "server.ts"), "utf8");
    // Passed as a getter, not called: /api/info reads it per request. Reported
    // whether or not the file exists, since Replay recreates a missing one.
    expect(server).toMatch(/welcomePath: resolveWelcomeSamplePath,/);
    // The bundled copy must never be what Replay opens.
    expect(server).not.toMatch(/welcomePath:\s*BUNDLED_WELCOME_PATH/);
  });
});
