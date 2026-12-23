import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resolveCodexCommand } from "../../../src/shared/integrations/detect-codex-cli.js";
import * as lookup from "../../../src/shared/integrations/path-lookup.js";

/**
 * What Tandem runs as `codex`: an absolute path to the real program, or
 * nothing. Real files; `platformOverride` picks the naming rules.
 */
const POSIX = process.platform !== "win32";
const LINUX = "x86_64-unknown-linux-musl";
const WINDOWS = "x86_64-pc-windows-msvc";

let root: string;
let home: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tandem-codex-cli-"));
  home = join(root, "home");
  mkdirSync(home);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function seed(...parts: string[]): string {
  const file = join(root, ...parts);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, "", { mode: 0o755 });
  return file;
}

const find = (platformOverride: NodeJS.Platform, ...dirs: string[]) =>
  resolveCodexCommand({
    platformOverride,
    archOverride: "x64",
    homeOverride: home,
    pathOverride: dirs.join(delimiter),
    installDirsOverride: [join(root, "brew")],
  });

describe.skipIf(!POSIX)("resolveCodexCommand off Windows", () => {
  it("finds the program on PATH, and nothing when there is none", () => {
    const codex = seed("bin", "codex");
    expect(find("linux", join(root, "empty"), join(root, "bin"))).toBe(codex);
    expect(find("linux", join(root, "empty"))).toBeNull();
  });

  it("skips a directory and a file that cannot be run", () => {
    mkdirSync(join(root, "a", "codex"), { recursive: true });
    chmodSync(seed("b", "codex"), 0o644);
    const codex = seed("c", "codex");
    expect(find("linux", ...["a", "b", "c"].map((d) => join(root, d)))).toBe(codex);
  });

  it("ignores empty and relative PATH entries, which mean the working directory", () => {
    seed("bin", "codex");
    expect(find("linux", "", ".", relative(process.cwd(), join(root, "bin")))).toBeNull();
  });

  it("falls back to ~/.local/bin", () => {
    const codex = seed("home", ".local", "bin", "codex");
    expect(find("linux", join(root, "empty"))).toBe(codex);
  });

  it("then to where Homebrew puts it, which a desktop app's PATH lacks", () => {
    const brewed = seed("brew", "codex");
    expect(find("darwin", join(root, "empty"))).toBe(brewed);
    const own = seed("home", ".local", "bin", "codex");
    expect(find("darwin", join(root, "empty"))).toBe(own);
  });

  describe("an npm install", () => {
    const pkg = ["lib", "node_modules", "@openai"];
    const vendor = ["vendor", LINUX, "bin", "codex"];
    let script: string;

    beforeEach(() => {
      script = seed(...pkg, "codex", "bin", "codex.js");
      mkdirSync(join(root, "bin"));
      symlinkSync(script, join(root, "bin", "codex"));
    });

    it.each([
      ["nested", [...pkg, "codex", "node_modules", "@openai", "codex-linux-x64", ...vendor]],
      ["beside it", [...pkg, "codex-linux-x64", ...vendor]],
      ["inside it", [...pkg, "codex", ...vendor]],
    ])("gives the real program when its package is %s", (_name, parts) => {
      const program = seed(...parts);
      expect(find("linux", join(root, "bin"))).toBe(program);
    });

    it("gives the script when the program is not there", () => {
      expect(find("linux", join(root, "bin"))).toBe(join(root, "bin", "codex"));
    });
  });
});

describe("resolveCodexCommand on Windows", () => {
  const program = ["npm", "node_modules", "@openai", "codex"];
  const vendored = ["node_modules", "@openai", "codex-win32-x64", "vendor", WINDOWS, "bin"];

  it("prefers codex.exe", () => {
    const exe = seed("bin", "codex.exe");
    expect(find("win32", join(root, "bin"))).toBe(exe);
  });

  it("goes past npm's codex.cmd to the program it starts, never to the .cmd", () => {
    seed("npm", "codex.cmd");
    expect(find("win32", join(root, "npm"))).toBeNull();
    const exe = seed(...program, ...vendored, "codex.exe");
    expect(find("win32", join(root, "npm"))).toBe(exe);
    // npm writes a quoted PATH entry when the folder has a space in it.
    expect(find("win32", `"${join(root, "npm")}"`)).toBe(exe);
  });

  it("never touches a network path, on PATH or as the home folder", () => {
    const isFile = vi.spyOn(lookup, "isFile");
    for (const share of ["\\\\server\\share", "//server/share", "\\\\?\\UNC\\server\\share"]) {
      expect(
        resolveCodexCommand({
          platformOverride: "win32",
          archOverride: "x64",
          homeOverride: share,
          pathOverride: share,
        }),
        share,
      ).toBeNull();
    }
    expect(isFile).not.toHaveBeenCalled();
  });
});
