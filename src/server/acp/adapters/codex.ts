import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { accountHome } from "../../../shared/integrations/account-home.js";
import { resolveCodexCommand } from "../../../shared/integrations/detect-codex-cli.js";
import { isPlainArguments } from "../../sessions/acp-tool-gate.js";
import { AcpRpcError } from "../transport.js";
import { type CodexCli, codexCli } from "./codex-cli.js";
import {
  type CodexLimits,
  codexConfig,
  codexEnv,
  codexLimits,
  isTooOldCodex,
  leftOn,
  limitArguments,
  limitsHold,
  OLDEST_CODEX,
  parseFeatures,
  parseServers,
} from "./codex-policy.js";
import type {
  AcpAgentAdapter,
  AcpCall,
  AcpLaunchResolution,
  AcpRefusal,
  AcpSpawnContext,
} from "./types.js";

/**
 * Codex over ACP (ADR-060), checked against codex 0.165 to 0.181.
 *
 * Codex does not speak ACP itself. `codex-acp` (Agent Client Protocol project,
 * Apache-2.0), one JavaScript file that ships with Tandem, does it for the
 * Codex the user has installed.
 */

/** codex-acp's own names for the read-only mode and the option that reports it. */
const READ_ONLY = "read-only";
/** codex-acp's own error codes: the plan is used up or a spending limit is
 *  reached, and Codex behind it was restarted and has lost the session. */
const USAGE_LIMIT = -32003;
const SESSION_LOST = 1001;

export interface CodexAdapterOptions {
  /** Tests only: a stand-in program, with the limits' environment kept. */
  launchOverride?: { command: string; args: string[] };
  /** Tests only: where codex-acp is. */
  bridge?: string;
}

/** Beside the built server. A source tree has only the package itself. */
function bridgePath(): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const file = here.endsWith(path.join("src", "server", "acp", "adapters"))
    ? "../../../../node_modules/@agentclientprotocol/codex-acp/dist/index.js"
    : "../codex-acp/index.js";
  const bridge = path.resolve(here, file);
  return existsSync(bridge) ? bridge : null;
}

const features = async (codex: CodexCli, limits: string[] = []) =>
  parseFeatures(await codex.ask(...limits, "features", "list"));
const servers = async (codex: CodexCli, limits: string[] = []) =>
  parseServers(await codex.ask(...limits, "mcp", "list", "--json"));

const refused = (code: AcpRefusal["code"], detail: string): AcpRefusal => ({
  ok: false,
  code,
  detail,
});

const UNREADABLE = refused(
  "config-unreadable",
  "Run `codex mcp list` and `codex features list` in a terminal to see why.",
);

/** This file can give Codex an execution environment in spite of Tandem. */
function environmentsFile(env: NodeJS.ProcessEnv, workdir: string): AcpRefusal | null {
  const [, home] = Object.entries(env).find(([name]) => /^CODEX_HOME$/i.test(name)) ?? [];
  const file = path.resolve(
    workdir,
    home || path.join(accountHome(), ".codex"),
    "environments.toml",
  );
  return existsSync(file)
    ? refused("config-conflict", `This file lets Codex run commands. Move it away: ${file}`)
    : null;
}

/** Each start asks twice, and the answer seldom changes. */
let lastLeftOn = "";

/** Codex's own word that the limits are in effect. */
async function checkLimits(codex: CodexCli, limits: CodexLimits): Promise<AcpRefusal | null> {
  const args = limitArguments(limits);
  const [on, connected, settings] = await Promise.all([
    features(codex, args),
    servers(codex, args),
    codex.settings(...args),
  ]);
  const names = leftOn(on).join(", ");
  if (names !== "" && names !== lastLeftOn) {
    console.error(`[Tandem] Codex leaves these features on: ${names}`);
  }
  lastLeftOn = names;
  return limitsHold({ features: on, servers: connected, ...settings })
    ? null
    : refused(
        "config-conflict",
        "A Codex setting on this computer, often one from a company, wins over Tandem's. " +
          "It turns on a feature, web search or a connected server that Tandem turns off.",
      );
}

async function resolveLaunch(
  ctx: AcpSpawnContext,
  signal: AbortSignal,
  bridge: string | null,
): Promise<AcpLaunchResolution> {
  const codex = resolveCodexCommand();
  if (codex === null) return refused("cli-missing", "Codex was not found on PATH.");
  if (bridge === null) return refused("bridge-missing", "codex-acp is not in this Tandem.");
  const env = codexEnv(ctx.env);
  const cli = codexCli(codex, { cwd: ctx.workdir, env, signal });
  let version: string;
  try {
    version = (await cli.ask("--version")).trim();
  } catch {
    return refused("cli-unusable", "Codex did not report its version.");
  }
  if (isTooOldCodex(version)) {
    return refused(
      "unsupported-version",
      `Tandem works with Codex ${OLDEST_CODEX} and later. Yours: ${version}`,
    );
  }
  let limits: CodexLimits;
  try {
    const known = [...(await features(cli)).keys()];
    // With plugins off already: Codex refuses a config that names a server which
    // only a plugin brings, even to switch it off.
    const configured = await servers(cli, limitArguments(codexLimits(known, [])));
    limits = codexLimits(known, configured.keys());
  } catch {
    return UNREADABLE;
  }
  const recheck = async (): Promise<AcpRefusal | null> =>
    environmentsFile(env, ctx.workdir) ?? (await checkLimits(cli, limits).catch(() => UNREADABLE));
  const refusal = await recheck();
  if (refusal) return refusal;
  return {
    ok: true,
    command: process.execPath,
    args: [bridge],
    env: {
      ...env,
      CODEX_PATH: codex,
      INITIAL_AGENT_MODE: READ_ONLY,
      CODEX_CONFIG: JSON.stringify(codexConfig(limits)),
    },
    secrets: [],
    version: version.replace(/^codex-cli /, ""),
    // Codex read its settings again when it started, and they may have changed.
    recheck,
  };
}

/** Codex answers these about its MCP servers itself. Named after Codex, not
 *  after a server, so a server of that name has to be ruled out: they are all
 *  switched off, and only these three may name one, and only ours. */
const RESOURCE_TOOLS: ReadonlySet<unknown> = new Set([
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
]);

interface McpCall {
  server: unknown;
  tool: unknown;
  arguments?: unknown;
}

const NOTHING_KNOWN: AcpCall = { tool: null, harmless: false };

function describeCall(call: McpCall, serverName: string): AcpCall {
  const args = isPlainArguments(call.arguments) ? call.arguments : {};
  if (call.server === serverName && typeof call.tool === "string") {
    return { tool: call.tool, harmless: false, args };
  }
  const about = args.server ?? serverName;
  const harmless = call.server === "codex" && RESOURCE_TOOLS.has(call.tool) && about === serverName;
  return { tool: null, harmless };
}

/** codex-acp sends `{server, tool, arguments}` with the first update of a call
 *  and nothing with later ones. The title is never read: a server could be
 *  named to look like ours in it. */
const readCall: AcpAgentAdapter["readCall"] = (update, before, serverName) => {
  if (!isPlainArguments(update.rawInput)) return before ?? NOTHING_KNOWN;
  const { server, tool, arguments: args } = update.rawInput;
  const call = describeCall({ server, tool, arguments: args }, serverName);
  // A call that turns into another one is nobody's.
  const same = !before || (before.tool === call.tool && before.harmless === call.harmless);
  return same ? call : NOTHING_KNOWN;
};

export function createCodexAdapter(opts: CodexAdapterOptions = {}): AcpAgentAdapter {
  const override = opts.launchOverride;
  return {
    kind: "codex",
    resolveLaunch: override
      ? async (ctx) => ({ ok: true, ...override, env: codexEnv(ctx.env), secrets: [] })
      : (ctx, signal) => resolveLaunch(ctx, signal, opts.bridge ?? bridgePath()),
    projectFiles: [".codex"],
    clientCapabilities: { session: { compaction: {} } },
    // No session file, so no text of the user's stays with Codex.
    sessionMeta: { codex: { ephemeral: true } },
    limitedMode: () => READ_ONLY,
    readCall,
    // A request names only the call, and is Tandem's only if it says it is
    // about an MCP tool and that call, still open, is one of ours.
    readRequest: ({ _meta }, known) => ({
      tool: _meta?.is_mcp_tool_approval === true && known?.args ? known.tool : null,
    }),
    asksForEverything: true,
    cancelsByItself: true,
    classifyExit: () => "crashed",
    // Codex's own words can quote the user's settings.
    errorDetail: "Run `codex` in a terminal to see whether it starts.",
    classifyTurnError: (err) => {
      if (!(err instanceof AcpRpcError)) return "error";
      if (err.code === USAGE_LIMIT) return "usage-limit";
      if (err.code === SESSION_LOST) return "crashed";
      return /authentication required|not (?:logged|signed) in/i.test(err.message)
        ? "auth-required"
        : "error";
    },
  };
}
