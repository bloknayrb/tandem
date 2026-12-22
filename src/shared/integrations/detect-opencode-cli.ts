import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, extname, isAbsolute, join, resolve } from "node:path";

import { rejectUnsafeWindowsPrefix } from "../windows-path-safety.js";
import type { ClaudeCliPresence } from "./contract.js";
import { binNamesFor, isFile, isOnPath } from "./path-lookup.js";

/**
 * Pure-built-ins probe for the `opencode` CLI binary, mirroring
 * `detect-claude-cli.ts` so both the server (`src/server/acp/`, `apply.ts`)
 * and `tandem doctor` share one filesystem-only resolver (zero spawns,
 * satisfying `doctor-spawn-allowlist.test.ts` and `#1609`).
 */

export interface DetectOpencodeCliOptions {
  homeOverride?: string;
  pathOverride?: string;
  platformOverride?: NodeJS.Platform;
}

export interface OpencodeLaunchOptions extends DetectOpencodeCliOptions {
  /** The managed agent's `TANDEM_OPENCODE_CMD`, read by its adapter and passed
   * in. Never read here: doctor and the setup status share this resolver, and
   * the variable says nothing about the installed OpenCode they report on. */
  opencodeCmdOverride?: string;
}

export interface OpencodeLaunch {
  /** Absolute path to the startable `opencode` binary, or `null` when none resolves. */
  command: string | null;
  /** True only when a Windows wrapper shim (`.cmd`/`.bat`/`.ps1`) or unstartable override was found instead of a native `.exe`. */
  knownUnstartable: boolean;
}

const WINDOWS_WRAPPER_EXTS = new Set([".cmd", ".bat", ".ps1"]);
/** The program behind the `opencode.cmd` that `npm install -g opencode-ai` puts
 *  on PATH, from 1.15.1. The shim cannot be spawned without a shell; this can. */
const NPM_BINARY = ["node_modules", "opencode-ai", "bin", "opencode.exe"];
const NOTHING: OpencodeLaunch = { command: null, knownUnstartable: false };
const UNSTARTABLE: OpencodeLaunch = { command: null, knownUnstartable: true };

/**
 * Pure filesystem probe for whether `opencode` is installed.
 * Deliberately never reads `TANDEM_OPENCODE_CMD` (#1609) and never spawns a child process.
 */
export function detectOpencodeCli(opts: DetectOpencodeCliOptions = {}): ClaudeCliPresence {
  const platform = opts.platformOverride ?? process.platform;
  const home = opts.homeOverride ?? homedir();

  if (isOnPath("opencode", { pathOverride: opts.pathOverride, platformOverride: platform })) {
    return "INSTALLED_ON_PATH";
  }

  const foundIn = (dir: string): boolean =>
    binNamesFor(platform, "opencode").some((name) => isFile(join(dir, name)));

  if (foundIn(join(home, ".opencode", "bin")) || foundIn(join(home, ".local", "bin"))) {
    return "INSTALLED_NOT_ON_PATH";
  }

  return "NOT_INSTALLED";
}

/**
 * Resolve the absolute executable path Tandem's ACP supervisor spawns via `tandem-reaper`.
 * Enforces `#2199`: absolute paths only, pre-stat UNC rejection on Windows, `.exe`-only on Windows.
 */
export function resolveOpencodeLaunch(opts: OpencodeLaunchOptions = {}): OpencodeLaunch {
  try {
    return resolveOpencodeLaunchUnguarded(opts);
  } catch {
    return NOTHING;
  }
}

function isExecutableCandidate(abs: string, win32: boolean): boolean {
  if (win32 && rejectUnsafeWindowsPrefix(abs) !== null) return false;
  if (!isFile(abs)) return false;
  if (!win32) {
    try {
      accessSync(abs, constants.X_OK);
    } catch {
      return false;
    }
  }
  return true;
}

/** npm ships a few hundred bytes of text under this name, and the package's
 *  install script puts the program there. Where scripts did not run it stays text. */
function isInstalledProgram(abs: string): boolean {
  return statSync(abs).size > 1_000_000;
}

function resolveConcreteOpencodePath(name: string, ext: string, win32: boolean): OpencodeLaunch {
  if (!isAbsolute(name)) return win32 ? UNSTARTABLE : NOTHING;
  if (win32) {
    const candidate = ext === "" ? `${name}.exe` : ext === ".exe" ? name : null;
    if (candidate === null) return UNSTARTABLE;
    const abs = resolve(candidate);
    return isExecutableCandidate(abs, true)
      ? { command: abs, knownUnstartable: false }
      : UNSTARTABLE;
  }
  const abs = resolve(name);
  return isExecutableCandidate(abs, false) ? { command: abs, knownUnstartable: false } : NOTHING;
}

function resolveOpencodeOnPath(stem: string, pathVar: string, win32: boolean): OpencodeLaunch {
  const wrappers = win32 ? binNamesFor("win32", stem).filter((n) => !n.endsWith(".exe")) : [];
  let sawWrapper = false;
  for (const raw of pathVar.split(delimiter)) {
    const dir = win32 ? raw.replace(/^"(.*)"$/, "$1") : raw;
    if (dir.length === 0 || !isAbsolute(dir)) continue;
    if (win32 && rejectUnsafeWindowsPrefix(dir) !== null) continue;
    const abs = resolve(join(dir, win32 ? `${stem}.exe` : stem));
    if (isExecutableCandidate(abs, win32)) return { command: abs, knownUnstartable: false };
    if (!wrappers.some((n) => isFile(join(dir, n)))) continue;
    const behindNpm = resolve(join(dir, ...NPM_BINARY));
    if (isExecutableCandidate(behindNpm, win32) && isInstalledProgram(behindNpm)) {
      return { command: behindNpm, knownUnstartable: false };
    }
    sawWrapper = true;
  }
  return { command: null, knownUnstartable: sawWrapper };
}

function resolveOpencodeInHome(
  homeOverride: string | undefined,
  win32: boolean,
): OpencodeLaunch | null {
  const home = homeOverride ?? homedir();
  if (win32 && rejectUnsafeWindowsPrefix(home) !== null) return null;
  const binName = win32 ? "opencode.exe" : "opencode";
  for (const dir of [join(home, ".opencode", "bin"), join(home, ".local", "bin")]) {
    const abs = resolve(join(dir, binName));
    if (isExecutableCandidate(abs, win32)) return { command: abs, knownUnstartable: false };
  }
  return null;
}

/** Only `.exe` starts on Windows; a `.cmd` or `.ps1` wrapper is named as such. */
function refusedWindowsExtension(ext: string): OpencodeLaunch | null {
  if (WINDOWS_WRAPPER_EXTS.has(ext)) return UNSTARTABLE;
  return ext === "" || ext === ".exe" ? null : NOTHING;
}

function resolveOpencodeLaunchUnguarded(opts: OpencodeLaunchOptions): OpencodeLaunch {
  const platform = opts.platformOverride ?? process.platform;
  const win32 = platform === "win32";
  const override = opts.opencodeCmdOverride;
  const name = override || "opencode";
  const ext = extname(name).toLowerCase();

  if (basename(name) !== name || (win32 && name.includes("/"))) {
    return resolveConcreteOpencodePath(name, ext, win32);
  }
  const refused = win32 ? refusedWindowsExtension(ext) : null;
  if (refused !== null) return refused;

  const stem = win32 && ext === ".exe" ? name.slice(0, -4) : name;
  const fromPath = resolveOpencodeOnPath(stem, opts.pathOverride ?? process.env.PATH ?? "", win32);
  if (fromPath.command !== null) return fromPath;

  if (override) return fromPath;
  return resolveOpencodeInHome(opts.homeOverride, win32) ?? fromPath;
}

/** True unless only a Windows wrapper shim or unstartable override was detected. */
export function isOpencodeBareNameLaunchable(opts: OpencodeLaunchOptions = {}): boolean {
  return !resolveOpencodeLaunch(opts).knownUnstartable;
}
