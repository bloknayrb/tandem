import fs from "node:fs";
import path from "node:path";

import { rejectUnsafeWindowsPrefix } from "../windows-path-safety.js";
import { type CodexHomeUnclear, codexConfigTarget } from "./client-config-paths.js";
import { readCodexConfigText } from "./codex-entry.js";
import { MAX_CLIENT_CONFIG_BYTES } from "./contract.js";

/**
 * Codex's `config.toml` as it is on disk. Built-ins plus the pure editor, so
 * the server's writer and `tandem doctor` read it the same way. Never throws,
 * and never repeats anything the file says.
 *
 * `linked`: the file or its folder is a link. Codex follows it, so this does
 * too, and reports what Codex really has; the writer won't write through one.
 */
export type CodexConfigFile =
  | { state: "missing"; linked: boolean }
  | { state: "ok"; linked: boolean; bytes: Buffer; text: string; root: Record<string, unknown> }
  | { state: "bad"; why: CodexConfigProblem };

/** `unreadable`: the system refused, or it is not a file. */
export type CodexConfigProblem = "unsafe-path" | "unreadable" | "too-large" | "malformed";

export const CODEX_PROBLEM_TEXT: Record<CodexConfigProblem, string> = {
  "unsafe-path": "Codex's config.toml is on a network path",
  unreadable: "Codex's config.toml could not be read",
  "too-large": "Codex's config.toml is too large for Tandem to read",
  malformed: "Codex's config.toml is not valid TOML",
};

/** Why Tandem can't tell which folder Codex uses. */
export const CODEX_HOME_TEXT: Record<CodexHomeUnclear, string> = {
  "relative-home": "CODEX_HOME is a relative path",
  "other-home": "USERPROFILE is not this Windows account's own folder",
};

export type CodexConfigLocation =
  | { state: "found"; path: string }
  | { state: "absent" | "unsafe-path" | CodexHomeUnclear };

/** Where Codex keeps its file, if there is a Codex: it makes the folder on its
 * first run. A folder the system won't show counts, so its error is reported. */
export function locateCodexConfig(
  opts: Parameters<typeof codexConfigTarget>[0] = {},
): CodexConfigLocation {
  const target = codexConfigTarget(opts);
  if (rejectUnsafeWindowsPrefix(target.screenInput) !== null) return { state: "unsafe-path" };
  if (target.path === null) return { state: target.unclear ?? "relative-home" };
  if (rejectUnsafeWindowsPrefix(target.path) !== null) return { state: "unsafe-path" };
  try {
    const folder = fs.lstatSync(path.dirname(target.path), { throwIfNoEntry: false });
    if (folder === undefined) return { state: "absent" };
  } catch {
    // Reading the file says what is wrong.
  }
  return { state: "found", path: target.path };
}

const MAX_LINKS = 8;

class UnsafeLinkError extends Error {}

/** Where `target` really is. Every hop is screened before anything looks at it,
 * because a link can name a network share. */
function followLinks(target: string): { path: string; linked: boolean; stat?: fs.Stats } {
  let at = target;
  for (let hops = 0; hops <= MAX_LINKS; hops++) {
    if (rejectUnsafeWindowsPrefix(at) !== null) throw new UnsafeLinkError();
    const stat = fs.lstatSync(at, { throwIfNoEntry: false });
    if (!stat?.isSymbolicLink()) return { path: at, linked: hops > 0, stat };
    at = path.resolve(path.dirname(at), fs.readlinkSync(at));
  }
  throw new Error("too many links");
}

const bad = (why: CodexConfigProblem): CodexConfigFile => ({ state: "bad", why });

export function readCodexConfigFile(configPath: string): CodexConfigFile {
  try {
    const folder = followLinks(path.dirname(configPath));
    const file = followLinks(path.join(folder.path, path.basename(configPath)));
    const linked = folder.linked || file.linked;
    if (!file.stat) return { state: "missing", linked };
    if (!file.stat.isFile()) return bad("unreadable");
    if (file.stat.size > MAX_CLIENT_CONFIG_BYTES) return bad("too-large");
    const bytes = fs.readFileSync(file.path);
    const config = readCodexConfigText(bytes);
    if (config.state === "malformed") return bad("malformed");
    return { state: "ok", linked, bytes, text: config.text, root: config.root };
  } catch (err) {
    return bad(err instanceof UnsafeLinkError ? "unsafe-path" : "unreadable");
  }
}
