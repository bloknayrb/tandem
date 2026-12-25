import {
  TANDEM_CLASSIFIER_GATED_TOOLS,
  TANDEM_PREAPPROVED_TOOLS,
} from "../../../shared/launcher/claude-flags.js";
import type { AcpSpawnContext } from "./types.js";

/**
 * The limits Tandem starts OpenCode with (ADR-060), measured on 1.19.6 and
 * 2.6.6.
 *
 * The first of two layers: Tandem's own check (`sessions/acp-tool-gate.ts`) is
 * the one that holds. Everything is denied, which also takes the tool out of
 * what the model is offered, and then Tandem's tools are named one by one.
 * OpenCode's own tools are listed as well as covered by `*`, because the user's
 * global config is merged in and may name them.
 *
 * Only 1.x keys: 1.19.6 hangs on a config that mixes both generations', and
 * 2.6.6 reads these.
 */

const OPENCODE_TOOLS = [
  "read",
  "glob",
  "grep",
  "list",
  "bash",
  "shell",
  "edit",
  "write",
  "patch",
  "webfetch",
  "websearch",
  "task",
  "skill",
  "external_directory",
] as const;

type Rule = "allow" | "ask" | "deny";

export function opencodePermissions(serverName: string): Record<string, Rule> {
  const rules: Record<string, Rule> = { "*": "deny" };
  for (const tool of OPENCODE_TOOLS) rules[tool] = "deny";
  for (const tool of TANDEM_PREAPPROVED_TOOLS) rules[`${serverName}_${tool}`] = "allow";
  for (const tool of TANDEM_CLASSIFIER_GATED_TOOLS) rules[`${serverName}_${tool}`] = "ask";
  return rules;
}

export function opencodeConfig(ctx: AcpSpawnContext): Record<string, unknown> {
  const permission = opencodePermissions(ctx.serverName);
  return {
    lsp: false,
    formatter: false,
    // Nobody watches these sessions, so none may be published.
    share: "disabled",
    server: { hostname: "127.0.0.1", mdns: false },
    permission,
    default_agent: ctx.agentName,
    agent: { [ctx.agentName]: { mode: "primary", description: "Tandem", permission } },
    // Tandem's own setup writes this entry for an OpenCode the user opens.
    // Left on, this run would hold a second connection that is not its own.
    // This key also turns off one the user's file has under `mcp.servers`
    // (measured on 1.19.6 and 2.6.6).
    mcp: { tandem: { type: "remote", url: ctx.mcpUrl, enabled: false } },
  };
}

/** Of the user's `OPENCODE_*` variables only credentials are passed on: the
 *  rest change config, permissions or the server. Windows ignores case. */
const KEPT_OPENCODE_ENV = /^OPENCODE_(?:\w+_)?API_KEY$/i;

function withLoopback(noProxy: string | undefined): string {
  const hosts = (noProxy ?? "").split(",").map((h) => h.trim());
  return [...new Set([...hosts, "127.0.0.1", "::1"])].filter(Boolean).join(",");
}

export function opencodeEnv(ctx: AcpSpawnContext, password: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(ctx.env)) {
    if (/^OPENCODE_/i.test(key) && !KEPT_OPENCODE_ENV.test(key)) continue;
    env[key] = value;
  }
  return {
    ...env,
    NO_COLOR: "1",
    NO_PROXY: withLoopback(env.NO_PROXY),
    no_proxy: withLoopback(env.no_proxy),
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_CONFIG_CONTENT: JSON.stringify(opencodeConfig(ctx)),
    // 1.x opens an HTTP server beside the pipe. Nobody is told this password.
    OPENCODE_SERVER_PASSWORD: password,
    // Tells the wake plugin that setup installs to stay out: this one has its own wake.
    TANDEM_MANAGED_AGENT: "1",
  };
}

/** The `acp` command line for a version, or null for one Tandem was not built for. */
export function opencodeArgs(version: string): string[] | null {
  const major = /(?:^|\s)v?(\d+)\.\d+\.\d+/.exec(version.trim())?.[1];
  // Only these flags beat a `server.hostname` in the user's global config, and
  // 2.x, which opens no server, refuses them.
  if (major === "1") {
    return ["acp", "--hostname", "127.0.0.1", "--port", "0", "--mdns", "false"];
  }
  return major === "2" ? ["acp"] : null;
}
