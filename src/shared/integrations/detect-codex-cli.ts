import { accessSync, constants, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";

import { rejectUnsafeWindowsPrefix } from "../windows-path-safety.js";
import { isFile } from "./path-lookup.js";

/**
 * Find the user's own Codex program, as an ABSOLUTE path Tandem can start
 * without a shell. Pure built-ins and filesystem probes: nothing is spawned.
 *
 * The rules are {@link resolveClaudeLaunch}'s (`detect-claude-cli.ts`), for the
 * same reasons: absolute PATH entries only (an empty or relative entry means
 * the working directory), a Windows network path refused before any `stat`
 * (the `stat` itself would send the user's credentials), and the execute bit
 * required off Windows. There is no environment override.
 *
 * One rule is Codex's own. `npm install -g @openai/codex` puts a script on
 * PATH, not the program: `codex.cmd` on Windows, which Node refuses to start
 * without a shell (the bug that blocked PR 1265), and elsewhere a
 * `#!/usr/bin/env node` file, which fails in a desktop app whose PATH has no
 * `node`. The real program sits in a platform package beside it, so that is
 * what this returns.
 */

export interface ResolveCodexOptions {
  homeOverride?: string;
  pathOverride?: string;
  platformOverride?: NodeJS.Platform;
  archOverride?: string;
}

/** npm's platform package and its target directory, by `platform-arch`. */
const NPM_PLATFORM: Readonly<Record<string, { pkg: string; triple: string }>> = {
  "linux-x64": { pkg: "codex-linux-x64", triple: "x86_64-unknown-linux-musl" },
  "linux-arm64": { pkg: "codex-linux-arm64", triple: "aarch64-unknown-linux-musl" },
  "darwin-x64": { pkg: "codex-darwin-x64", triple: "x86_64-apple-darwin" },
  "darwin-arm64": { pkg: "codex-darwin-arm64", triple: "aarch64-apple-darwin" },
  "win32-x64": { pkg: "codex-win32-x64", triple: "x86_64-pc-windows-msvc" },
  "win32-arm64": { pkg: "codex-win32-arm64", triple: "aarch64-pc-windows-msvc" },
};

/** Total: never throws. Read per use, never cached, so a new install is found. */
export function resolveCodexCommand(opts: ResolveCodexOptions = {}): string | null {
  try {
    return resolveUnguarded(opts);
  } catch {
    return null;
  }
}

function resolveUnguarded(opts: ResolveCodexOptions): string | null {
  const platform = opts.platformOverride ?? process.platform;
  const win32 = platform === "win32";
  const npm = NPM_PLATFORM[`${platform}-${opts.archOverride ?? process.arch}`];
  const program = win32 ? "codex.exe" : "codex";
  const unsafe = (path: string): boolean => win32 && rejectUnsafeWindowsPrefix(path) !== null;

  const startable = (candidate: string): string | null => {
    const path = resolve(candidate);
    if (unsafe(path) || !isFile(path)) return null;
    if (win32) return path;
    try {
      accessSync(path, constants.X_OK);
      return path;
    } catch {
      return null;
    }
  };

  /** The program inside an npm install whose `@openai/codex` package is `root`. */
  const inNpmPackage = (root: string): string | null => {
    if (npm === undefined) return null;
    const vendored = join("vendor", npm.triple, "bin", program);
    return (
      startable(join(root, "node_modules", "@openai", npm.pkg, vendored)) ??
      startable(join(dirname(root), npm.pkg, vendored)) ??
      startable(join(root, vendored))
    );
  };

  const inDirectory = (dir: string): string | null => {
    if (win32) {
      const native = startable(join(dir, program));
      if (native !== null) return native;
      return isFile(join(dir, "codex.cmd"))
        ? inNpmPackage(join(dir, "node_modules", "@openai", "codex"))
        : null;
    }
    const found = startable(join(dir, program));
    if (found === null) return null;
    const real = realpathSync(found);
    if (basename(real) !== "codex.js") return found;
    // The script itself still works wherever `node` is on PATH.
    return inNpmPackage(dirname(dirname(real))) ?? found;
  };

  for (const raw of (opts.pathOverride ?? process.env.PATH ?? "").split(delimiter)) {
    const dir = win32 ? raw.replace(/^"(.*)"$/, "$1") : raw;
    if (dir.length === 0 || !isAbsolute(dir) || unsafe(dir)) continue;
    const hit = inDirectory(dir);
    if (hit !== null) return hit;
  }

  const home = opts.homeOverride ?? homedir();
  return unsafe(home) ? null : inDirectory(join(home, ".local", "bin"));
}
