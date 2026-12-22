import fs from "node:fs";
import path from "node:path";

import { codexConfigTarget } from "../shared/integrations/client-config-paths.js";
import {
  type CodexConfigProblem,
  readCodexConfigFile,
} from "../shared/integrations/codex-config-file.js";
import { type CodexEntryState, codexEntryState } from "../shared/integrations/codex-entry.js";
import { rejectUnsafeWindowsPrefix } from "../shared/windows-path-safety.js";

/**
 * `tandem doctor`'s look at Codex's `config.toml`: reads the one file, starts
 * nothing, and says nothing out of it but Tandem's own tool names.
 */

export interface CodexDoctorOutcome {
  status: "pass" | "warn";
  message: string;
  fix?: string;
  data?: Record<string, unknown>;
}

const SETUP = "Run `tandem setup --apply --target=codex` (or connect it in the Setup Wizard)";
const LINES = "Run `tandem setup --apply --target=codex` to see the lines to put in config.toml";

const warn = (
  state: string,
  message: string,
  fix: string,
  data: Record<string, unknown> = {},
): CodexDoctorOutcome => ({
  status: "warn",
  message: `Codex MCP config: ${message}`,
  fix,
  data: { state, ...data },
});

const PROBLEMS: Record<CodexConfigProblem, [message: string, fix: string]> = {
  "unsafe-path": ["config.toml is on a network path", "Move the Codex folder to this computer"],
  linked: ["config.toml or its folder is a link, which Tandem doesn't write through", LINES],
  unreadable: ["config.toml could not be read", "Check that your user can read the file"],
  "too-large": [
    "config.toml is too large for Tandem to read",
    "Make the file smaller, then run doctor again",
  ],
  malformed: [
    "config.toml is not valid TOML",
    "Fix the mistake in the file, then run doctor again",
  ],
};

function reachesPort(url: string | undefined, mcpPort: number): boolean {
  if (url === undefined || !URL.canParse(url)) return false;
  const { hostname, port, pathname } = new URL(url);
  return (
    ["127.0.0.1", "localhost", "[::1]"].includes(hostname) &&
    port === String(mcpPort) &&
    pathname.replace(/\/$/, "") === "/mcp"
  );
}

export function evaluateCodexEntry(
  entry: CodexEntryState | undefined,
  mcpPort: number,
): CodexDoctorOutcome {
  if (entry === undefined) {
    return {
      status: "pass",
      message: `Codex MCP config: not connected to Tandem. To connect it: ${SETUP}`,
      data: { state: "not-connected" },
    };
  }
  if (entry.transport === "unusable") {
    return warn(
      "unusable",
      "the tandem entry has no address, and Codex won't start with it",
      "Delete the tandem entry under mcp_servers in config.toml, then run `tandem setup --apply --target=codex`",
    );
  }
  if (entry.transport === "command" || !reachesPort(entry.url, mcpPort)) {
    return warn("other-address", "the tandem entry doesn't point at this Tandem", LINES);
  }
  if (entry.disabled) {
    return warn(
      "disabled",
      "the tandem entry is switched off (enabled = false)",
      "Remove `enabled = false` under [mcp_servers.tandem] in config.toml",
    );
  }
  if (entry.hidden.length > 0) {
    return warn(
      "hidden",
      `your settings hide tools Codex replies with: ${entry.hidden.join(", ")}`,
      "Change enabled_tools, disabled_tools or the tool's own `enabled` under [mcp_servers.tandem]",
      { hidden: entry.hidden },
    );
  }
  if (entry.asksBefore.length > 0) {
    return warn(
      "asks",
      `Codex will stop to ask before it uses ${entry.asksBefore.join(", ")}, so a reply can wait unseen in its terminal`,
      LINES,
      { asksBefore: entry.asksBefore },
    );
  }
  return {
    status: "pass",
    message: `Codex MCP config: connected${
      entry.editsWithoutAsking ? "; your settings let it edit documents without asking" : ""
    }`,
    data: { state: "connected", editsWithoutAsking: entry.editsWithoutAsking },
  };
}

function folderExists(dir: string): boolean {
  try {
    return fs.lstatSync(dir, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return true;
  }
}

/** `null` when there is no Codex folder, so nothing to say. */
export function checkCodexMcpConfigOutcome(
  mcpPort: number,
  opts: { homeOverride?: string; codexHomeOverride?: string } = {},
): CodexDoctorOutcome | null {
  const target = codexConfigTarget(opts);
  if (target.path === null) {
    return warn(
      "relative-home",
      "CODEX_HOME is a relative path, so Tandem can't tell which folder Codex uses",
      "Set CODEX_HOME to a full path, or remove it",
    );
  }
  const unsafe =
    rejectUnsafeWindowsPrefix(target.screenInput) ?? rejectUnsafeWindowsPrefix(target.path);
  if (unsafe !== null) return warn("unsafe-path", ...PROBLEMS["unsafe-path"]);
  if (!folderExists(path.dirname(target.path))) return null;
  const file = readCodexConfigFile(target.path);
  if (file.state === "bad") return warn(file.why, ...PROBLEMS[file.why]);
  return evaluateCodexEntry(file.state === "ok" ? codexEntryState(file.root) : undefined, mcpPort);
}
