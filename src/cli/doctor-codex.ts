import {
  CODEX_HOME_TEXT,
  CODEX_PROBLEM_TEXT,
  type CodexConfigProblem,
  locateCodexConfig,
  readCodexConfigFile,
} from "../shared/integrations/codex-config-file.js";
import {
  type CodexEntryState,
  codexEntryState,
  tandemUrlPort,
} from "../shared/integrations/codex-entry.js";
import type { OpencodeDoctorOutcome } from "./doctor-opencode.js";

/**
 * `tandem doctor`'s look at Codex's `config.toml`: reads the one file, starts
 * nothing, and says nothing out of it but Tandem's own tool names.
 */

type CodexDoctorOutcome = OpencodeDoctorOutcome;

const SETUP = "Run `tandem setup --apply --target=codex` (or connect it in the Setup Wizard)";
const LINES = "Run `tandem setup --apply --target=codex` to see what to change in config.toml";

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

const PROBLEM_FIXES: Record<CodexConfigProblem, string> = {
  "unsafe-path": "Move the Codex folder to this computer",
  unreadable: "Check that your user can read the file",
  "too-large": "Make the file smaller, then run doctor again",
  malformed: "Fix the mistake in the file, then run doctor again",
};

const problem = (why: CodexConfigProblem): CodexDoctorOutcome => ({
  status: "warn",
  message: CODEX_PROBLEM_TEXT[why],
  fix: PROBLEM_FIXES[why],
  data: { state: why },
});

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
  if (entry.url === undefined || tandemUrlPort(entry.url) !== mcpPort) {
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
      `your settings hide tools Codex needs to answer you: ${entry.hidden.join(", ")}`,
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

/** `null` when there is no Codex folder, so nothing to say. */
export function checkCodexMcpConfigOutcome(
  mcpPort: number,
  opts: { homeOverride?: string; codexHomeOverride?: string } = {},
): CodexDoctorOutcome | null {
  const found = locateCodexConfig(opts);
  switch (found.state) {
    case "absent":
      return null;
    case "unsafe-path":
      return problem(found.state);
    case "relative-home":
    case "other-home":
      return warn(
        found.state,
        `${CODEX_HOME_TEXT[found.state]}, so Tandem can't tell which folder Codex uses`,
        found.state === "relative-home"
          ? "Set CODEX_HOME to a full path, or remove it"
          : "Set CODEX_HOME to the full path of Codex's folder",
      );
    case "found": {
      const file = readCodexConfigFile(found.path);
      if (file.state === "bad") return problem(file.why);
      const entry = file.state === "ok" ? codexEntryState(file.root) : undefined;
      return evaluateCodexEntry(entry, mcpPort);
    }
  }
}
