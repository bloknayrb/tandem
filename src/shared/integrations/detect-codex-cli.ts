import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

import { rejectUnsafeWindowsPrefix } from "../windows-path-safety.js";
import { isFile, startableFile, startablePathDirs } from "./path-lookup.js";

/**
 * Find the user's own Codex program, as an ABSOLUTE path Tandem can start
 * without a shell. Pure built-ins and filesystem probes: nothing is spawned.
 *
 * What may be started, and from where, is `path-lookup.ts`'s rule, shared with
 * `resolveClaudeLaunch`. There is no environment override.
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
  installDirsOverride?: readonly string[];
}

/** Where Homebrew and npm put programs. A desktop app opened from the Dock or a
 *  menu has a PATH without them. Another npm prefix (nvm's, say) is not found there. */
const INSTALL_DIRS: Partial<Record<NodeJS.Platform, readonly string[]>> = {
  darwin: ["/opt/homebrew/bin", "/usr/local/bin"],
  linux: ["/usr/local/bin", "/home/linuxbrew/.linuxbrew/bin"],
};

/** The target directory inside npm's `codex-<platform>-<arch>` package. */
const NPM_TRIPLE: Readonly<Record<string, string>> = {
  "linux-x64": "x86_64-unknown-linux-musl",
  "linux-arm64": "aarch64-unknown-linux-musl",
  "darwin-x64": "x86_64-apple-darwin",
  "darwin-arm64": "aarch64-apple-darwin",
  "win32-x64": "x86_64-pc-windows-msvc",
  "win32-arm64": "aarch64-pc-windows-msvc",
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
  const target = `${platform}-${opts.archOverride ?? process.arch}`;
  const triple = NPM_TRIPLE[target];
  const program = win32 ? "codex.exe" : "codex";
  const startable = (candidate: string): string | null => startableFile(candidate, platform);

  /** The program inside an npm install whose `@openai/codex` package is `root`. */
  const inNpmPackage = (root: string): string | null => {
    if (triple === undefined) return null;
    const vendored = join("vendor", triple, "bin", program);
    return (
      startable(join(root, "node_modules", "@openai", `codex-${target}`, vendored)) ??
      startable(join(dirname(root), `codex-${target}`, vendored)) ??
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
    let real: string;
    try {
      real = realpathSync(found);
    } catch {
      return found; // it was there a moment ago: an unreadable link must not end the search
    }
    if (basename(real) !== "codex.js") return found;
    // The script itself still works wherever `node` is on PATH.
    return inNpmPackage(dirname(dirname(real))) ?? found;
  };

  const home = opts.homeOverride ?? homedir();
  const homeIsSafe = !win32 || rejectUnsafeWindowsPrefix(home) === null;
  for (const dir of [
    ...startablePathDirs(opts.pathOverride ?? process.env.PATH ?? "", platform),
    ...(homeIsSafe ? [join(home, ".local", "bin")] : []),
    ...(opts.installDirsOverride ?? INSTALL_DIRS[platform] ?? []),
  ]) {
    const hit = inDirectory(dir);
    if (hit !== null) return hit;
  }
  return null;
}
