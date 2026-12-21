import fs from "node:fs";

import { rejectUnsafeWindowsPrefix } from "../windows-path-safety.js";
import { type ExistingConfigReadStatus, MAX_CLIENT_CONFIG_BYTES } from "./contract.js";

/**
 * Pure read-only parser/projector for OpenCode's `opencode.json` (ADR-060 D3).
 *
 * Lives in `src/shared/integrations/` with zero server or `child_process`
 * imports so both `src/server/integrations/opencode-config.ts` and
 * `src/cli/doctor-opencode.ts` can share the exact same read + scrub semantics
 * without pulling `acl-win.ts` into the `tandem doctor` import graph.
 */

export interface OpenCodeMcpEntry {
  type?: "http" | "remote";
  url?: string;
  command?: string;
  args?: string[];
}

export interface OpenCodeReadResult {
  status: ExistingConfigReadStatus;
  tandemEntry?: OpenCodeMcpEntry;
  /** True when a sibling `opencode.jsonc` exists and blocks safe JSON mutation. */
  jsoncBlocking?: boolean;
  errorMessage?: string;
}

export function isPlainJsonObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function lstatOrNull(filePath: string): fs.Stats | null {
  try {
    return fs.lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw err;
  }
}

/** Check whether sibling `opencode.jsonc` exists and blocks JSON mutation (lstat only). */
export function hasBlockingJsoncSibling(configPath: string): boolean {
  if (!configPath.endsWith("opencode.json")) return false;
  const jsoncPath = `${configPath}c`;
  try {
    const st = fs.lstatSync(jsoncPath);
    if (!st.isFile() || st.size > MAX_CLIENT_CONFIG_BYTES) return true;
    // OpenCode reads `opencode.jsonc` alongside `opencode.json`; refuse mutating a
    // sibling `opencode.json` whenever `opencode.jsonc` is present so we never shadow
    // or conflict with the user's JSONC file.
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    return true;
  }
}

/**
 * Project a raw OpenCode MCP entry onto the wire `McpEntry` shape, strictly
 * scrubbing `headers`, `env`, `environment`, and `oauth` (#1558).
 */
export function projectOpencodeMcpEntry(raw: unknown): OpenCodeMcpEntry | undefined {
  if (!isPlainJsonObject(raw)) return undefined;
  const entry: OpenCodeMcpEntry = {};
  if (raw.type === "http" || raw.type === "remote") entry.type = raw.type;
  if (typeof raw.url === "string") entry.url = raw.url;
  if (Array.isArray(raw.command) && raw.command.every((c) => typeof c === "string")) {
    const [cmd, ...args] = raw.command as string[];
    if (cmd !== undefined) entry.command = cmd;
    if (args.length > 0) entry.args = args;
  } else if (typeof raw.command === "string") {
    entry.command = raw.command;
  }
  return entry;
}

function extractRawTandemEntry(root: Record<string, unknown>): unknown {
  const mcp = root.mcp;
  if (!isPlainJsonObject(mcp)) return undefined;
  if (isPlainJsonObject(mcp.servers) && "tandem" in mcp.servers) {
    return mcp.servers.tandem;
  }
  return mcp.tandem;
}

/** Non-mutating read of `opencode.json` for wizard detection and `tandem doctor`. */
export function readOpencodeTandemEntry(
  configPath: string,
  screenInput?: string,
): OpenCodeReadResult {
  if (screenInput !== undefined && rejectUnsafeWindowsPrefix(screenInput) !== null) {
    return { status: "error", errorMessage: "Config path uses an unsafe Windows prefix" };
  }
  if (rejectUnsafeWindowsPrefix(configPath) !== null) {
    return { status: "error", errorMessage: "Config path uses an unsafe Windows prefix" };
  }
  if (hasBlockingJsoncSibling(configPath)) {
    return {
      status: "malformed",
      jsoncBlocking: true,
      errorMessage:
        "Found opencode.jsonc with comments — add Tandem's MCP entry manually to preserve comments.",
    };
  }
  let stat: fs.Stats | null;
  try {
    stat = lstatOrNull(configPath);
  } catch (err) {
    return { status: "error", errorMessage: (err as Error).message };
  }
  if (!stat) return { status: "missing" };
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { status: "error", errorMessage: "opencode.json is not a regular file" };
  }
  if (stat.size > MAX_CLIENT_CONFIG_BYTES) {
    return { status: "malformed", errorMessage: "opencode.json exceeds size limit" };
  }
  let raw: string;
  try {
    raw = fs.readFileSync(configPath, "utf8");
  } catch (err) {
    return { status: "error", errorMessage: (err as Error).message };
  }
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: "malformed", errorMessage: "opencode.json is not valid JSON" };
  }
  if (!isPlainJsonObject(parsed)) {
    return { status: "malformed", errorMessage: "opencode.json root must be a JSON object" };
  }
  if (parsed.mcp !== undefined && !isPlainJsonObject(parsed.mcp)) {
    return { status: "malformed", errorMessage: "opencode.json mcp field must be an object" };
  }
  const tandem = extractRawTandemEntry(parsed);
  return {
    status: "ok",
    ...(tandem !== undefined ? { tandemEntry: projectOpencodeMcpEntry(tandem) } : {}),
  };
}
