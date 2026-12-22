import fs from "node:fs";

import { rejectUnsafeWindowsPrefix } from "../windows-path-safety.js";
import { type ExistingConfigReadStatus, MAX_CLIENT_CONFIG_BYTES } from "./contract.js";

/**
 * Pure read-only parser/projector for OpenCode's global config (ADR-060 D3).
 *
 * Lives in `src/shared/integrations/` with zero server or `child_process`
 * imports so both `src/server/integrations/opencode-config.ts` and
 * `src/cli/doctor-opencode.ts` can share the exact same read + scrub semantics
 * without pulling `acl-win.ts` into the `tandem doctor` import graph.
 *
 * OpenCode loads `opencode.json` AND `opencode.jsonc` from the same folder and
 * deep-merges them, the `.jsonc` winning field by field (measured on 1.19.6,
 * whose first run creates a comment-free `opencode.jsonc`). So a `.jsonc` file
 * is no obstacle to a Tandem entry in `opencode.json`, unless it holds a Tandem
 * entry of its own. Tandem reads both and writes only `opencode.json`.
 */

export interface OpenCodeMcpEntry {
  type?: "http" | "remote";
  url?: string;
  command?: string;
  args?: string[];
}

export type OpencodeFileName = "opencode.json" | "opencode.jsonc";

export interface OpenCodeReadResult {
  status: ExistingConfigReadStatus;
  tandemEntry?: OpenCodeMcpEntry;
  /** The entry says `enabled: false`: OpenCode has it but won't connect. */
  disabled?: true;
  /** The file Tandem would have to change but won't, so the user has to: an
   * `opencode.jsonc` with its own Tandem entry, or an `opencode.json` whose
   * comments a rewrite would delete. */
  manualEditFile?: OpencodeFileName;
  errorMessage?: string;
}

/** One config file, read without following links. `commented` means it parses
 * only once comments and trailing commas are ignored. */
export type OpencodeFile =
  | { state: "missing" }
  | { state: "ok"; root: Record<string, unknown>; raw: string; commented: boolean }
  | {
      state: "bad";
      status: "malformed" | "error";
      oversize?: true;
      errorMessage: string;
    };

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

/** Path of the `opencode.jsonc` beside an `opencode.json`. */
export function jsoncSiblingPath(configPath: string): string {
  return `${configPath}c`;
}

/** Blank out comments and trailing commas. A string literal is matched first in
 * each pass, so a `//` or `,}` inside one survives. For reading only: Tandem
 * never writes a file that needed this. */
function stripJsonComments(text: string): string {
  const keepStrings = (_match: string, str: string | undefined): string => str ?? "";
  return text
    .replace(/("(?:\\.|[^"\\])*")|\/\/[^\n\r]*|\/\*[\s\S]*?\*\//g, keepStrings)
    .replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, keepStrings);
}

function parseConfigText(raw: string): { value: unknown; commented: boolean } | null {
  try {
    return { value: JSON.parse(raw), commented: false };
  } catch {
    // Not strict JSON; it may still be JSON with comments.
  }
  try {
    return { value: JSON.parse(stripJsonComments(raw)), commented: true };
  } catch {
    return null;
  }
}

/** Read one OpenCode config file. Never follows a link, never throws. */
export function readOpencodeFile(filePath: string, name: OpencodeFileName): OpencodeFile {
  const bad = (status: "malformed" | "error", detail: string): OpencodeFile => ({
    state: "bad",
    status,
    errorMessage: `${name} ${detail}`,
  });
  let raw: string;
  try {
    const stat = lstatOrNull(filePath);
    if (!stat) return { state: "missing" };
    if (!stat.isFile()) return bad("error", "is not a regular file");
    if (stat.size > MAX_CLIENT_CONFIG_BYTES) {
      return {
        state: "bad",
        status: "malformed",
        oversize: true,
        errorMessage: `${name} exceeds size limit`,
      };
    }
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    return bad("error", `could not be read (${(err as NodeJS.ErrnoException).code ?? "unknown"})`);
  }
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  const parsed = parseConfigText(raw);
  if (parsed === null) return bad("malformed", "is not valid JSON");
  if (!isPlainJsonObject(parsed.value)) {
    return bad("malformed", "root must be a JSON object");
  }
  if (parsed.value.mcp !== undefined && !isPlainJsonObject(parsed.value.mcp)) {
    return bad("malformed", "mcp field must be an object");
  }
  return { state: "ok", root: parsed.value, raw, commented: parsed.commented };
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

/** Tandem's raw entry in one file. OpenCode reads `mcp.tandem` (v1) and
 * `mcp.servers.tandem` (v2); where a file has both, 1.19.6 uses the first. */
export function rawTandemEntryIn(file: OpencodeFile): unknown {
  if (file.state !== "ok" || !isPlainJsonObject(file.root.mcp)) return undefined;
  const mcp = file.root.mcp;
  if (mcp.tandem !== undefined) return mcp.tandem;
  return isPlainJsonObject(mcp.servers) ? mcp.servers.tandem : undefined;
}

/** The entry OpenCode ends up with: `opencode.jsonc` over `opencode.json`. */
function effectiveTandemEntry(json: unknown, jsonc: unknown): unknown {
  if (isPlainJsonObject(json) && isPlainJsonObject(jsonc)) return { ...json, ...jsonc };
  return jsonc ?? json;
}

function manualEditFileFor(json: OpencodeFile, jsonc: OpencodeFile): OpencodeFileName | undefined {
  if (rawTandemEntryIn(jsonc) !== undefined) return "opencode.jsonc";
  if (json.state === "ok" && json.commented) return "opencode.json";
  return undefined;
}

/** Non-mutating read of OpenCode's config for wizard detection and `tandem doctor`. */
export function readOpencodeTandemEntry(
  configPath: string,
  screenInput?: string,
): OpenCodeReadResult {
  if (
    rejectUnsafeWindowsPrefix(screenInput ?? configPath) !== null ||
    rejectUnsafeWindowsPrefix(configPath) !== null
  ) {
    return { status: "error", errorMessage: "Config path uses an unsafe Windows prefix" };
  }
  const json = readOpencodeFile(configPath, "opencode.json");
  const jsonc = readOpencodeFile(jsoncSiblingPath(configPath), "opencode.jsonc");
  for (const file of [json, jsonc]) {
    if (file.state === "bad") return { status: file.status, errorMessage: file.errorMessage };
  }
  if (json.state === "missing" && jsonc.state === "missing") return { status: "missing" };

  const raw = effectiveTandemEntry(rawTandemEntryIn(json), rawTandemEntryIn(jsonc));
  const tandemEntry = projectOpencodeMcpEntry(raw);
  const manualEditFile = manualEditFileFor(json, jsonc);
  return {
    status: "ok",
    ...(tandemEntry ? { tandemEntry } : {}),
    ...(isPlainJsonObject(raw) && raw.enabled === false ? { disabled: true as const } : {}),
    ...(manualEditFile ? { manualEditFile } : {}),
  };
}
