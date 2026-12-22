import fs from "node:fs";
import path from "node:path";

import { rejectUnsafeWindowsPrefix } from "../windows-path-safety.js";
import { readCodexConfigText } from "./codex-entry.js";
import { MAX_CLIENT_CONFIG_BYTES } from "./contract.js";

/**
 * Codex's `config.toml` as it is on disk. Built-ins plus the pure editor, so
 * the server's writer and `tandem doctor` read it the same way. Never follows a
 * link, never throws, and never repeats anything the file says.
 */
export type CodexConfigFile =
  | { state: "missing" }
  | { state: "ok"; bytes: Buffer; text: string; root: Record<string, unknown> }
  | { state: "bad"; why: CodexConfigProblem };

/** `linked`: the file or its folder is a link, which Codex follows and Tandem
 * won't. `unreadable`: the system refused, or it is not a file. */
export type CodexConfigProblem =
  | "unsafe-path"
  | "linked"
  | "unreadable"
  | "too-large"
  | "malformed";

const bad = (why: CodexConfigProblem): CodexConfigFile => ({ state: "bad", why });

function lstatOrUndefined(target: string): fs.Stats | undefined {
  return fs.lstatSync(target, { throwIfNoEntry: false });
}

export function readCodexConfigFile(configPath: string): CodexConfigFile {
  if (rejectUnsafeWindowsPrefix(configPath) !== null) return bad("unsafe-path");
  try {
    if (lstatOrUndefined(path.dirname(configPath))?.isSymbolicLink()) return bad("linked");
    const stat = lstatOrUndefined(configPath);
    if (!stat) return { state: "missing" };
    if (stat.isSymbolicLink()) return bad("linked");
    if (!stat.isFile()) return bad("unreadable");
    if (stat.size > MAX_CLIENT_CONFIG_BYTES) return bad("too-large");
    const bytes = fs.readFileSync(configPath);
    const config = readCodexConfigText(bytes);
    if (config.state === "malformed") return bad("malformed");
    return { state: "ok", bytes, text: config.text, root: config.root };
  } catch {
    return bad("unreadable");
  }
}
