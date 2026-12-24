import { agentEnv } from "./agent-env.js";

/**
 * The limits Tandem starts Codex with (ADR-060), measured on codex 0.179.0
 * and 0.180.0 with codex-acp 2.17.0.
 *
 * As for OpenCode, the first of three layers: Tandem refuses every request that
 * is not for one of its own tools, and `sessions/acp-tool-gate.ts` holds.
 *
 * - No execution environment (`CODEX_EXEC_SERVER_URL=none`). `apply_patch` can
 *   not be switched off and reads its target before it asks, so refusing the
 *   request would come too late. Without an environment it reads nothing.
 * - Every feature off but one. A list of names to switch off would miss what
 *   the next release adds.
 * - Every MCP server of the user's off. One their config approves would run
 *   without asking anybody.
 * - Web search off, and no instructions read from files.
 *
 * `CODEX_CONFIG` is not the top layer: a company's managed config wins over it.
 * So `codex.ts` asks Codex itself, at every start, what is in effect.
 */

/** Tested versions. A new minor version may add a tool that asks nobody. */
export const TESTED_CODEX = ["0.179", "0.180"] as const;

export function isTestedCodex(version: string): boolean {
  return TESTED_CODEX.some((tested) => version.trim().startsWith(`codex-cli ${tested}.`));
}

/** Without it every MCP call fails. */
const KEPT_FEATURE = "tool_call_mcp_elicitation";

/** Listed by a tested version, which then refuses a config that names them. */
const UNSETTABLE: ReadonlySet<string> = new Set([
  "chatgpt_account_switching",
  "code_mode_all_tools_schema",
  "code_mode_schema_composition",
  "compress_skill_paths",
  "config_tools",
  "defer_async_user_messaging",
  "defer_current_time_tool",
  "defer_environment_context",
  "defer_goal_tools",
  "guardian_audio_transcription",
  "hide_model_catalog_in_context",
  "host_skills_read",
  "mcp_direct_call_mixed_output",
  "mcp_refresh_reason_telemetry",
  "model_catalog_lookup",
  "omit_tool_namespace_descriptions",
  "pathless_host_skills",
  "pets",
  "pets_creation",
  "prefer_search_mcp",
  "reuse_executor_config_for_mcp",
  "rollout_image_blobs",
]);

/** On whatever is asked, in 0.179.0 and 0.180.0. None gives the model a tool here. */
const STUCK_ON: ReadonlySet<string> = new Set([
  "analytics_plan_history",
  "daemon_updates",
  "defer_async_user_messaging",
  "defer_goal_tools",
  "hide_model_catalog_in_context",
  "item_ids",
  "model_catalog_lookup",
  "pets",
  "pets_creation",
  "realtime_conversation",
  "resize_all_images",
  "terminal_resize_reflow",
  "tool_search_always_defer_mcp_tools",
  "tui_app_server",
  "unified_exec",
  "worktrees",
]);

/** `codex features list`: a name, a stage of one or more words, true or false. */
export function parseFeatures(listed: string): Map<string, boolean> {
  const features = new Map<string, boolean>();
  for (const line of listed.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    const row = /^([\w.]+)\s+\S.*?\s(true|false)\s*$/.exec(line);
    // One that is passed over could be a feature that stays on.
    if (!row) throw new Error("not a feature");
    features.set(row[1], row[2] === "true");
  }
  return features;
}

/** `codex mcp list --json`, names and switches only: the rest can hold secrets. */
export function parseServers(listed: string): Map<string, boolean> {
  const servers = new Map<string, boolean>();
  const rows: unknown = JSON.parse(listed);
  if (!Array.isArray(rows)) throw new Error("not a list");
  for (const row of rows as Array<{ name?: unknown; enabled?: unknown } | null>) {
    if (typeof row?.name !== "string") throw new Error("a server without a name");
    servers.set(row.name, row.enabled !== false);
  }
  return servers;
}

export interface CodexLimits {
  features: Record<string, false>;
  mcp_servers: Record<string, { enabled: false }>;
}

/** What to switch off, by the names this Codex and this config have. */
export function codexLimits(features: Iterable<string>, servers: Iterable<string>): CodexLimits {
  const off = [...features].filter((name) => name !== KEPT_FEATURE && !UNSETTABLE.has(name));
  return {
    features: Object.fromEntries(off.map((name) => [name, false as const])),
    mcp_servers: Object.fromEntries(
      [...servers].map((name) => [name, { enabled: false as const }]),
    ),
  };
}

/** The same for every Codex. A company's config can win over these too. */
const SETTINGS = { web_search: "disabled", project_doc_max_bytes: 0 } as const;

/** Whether Codex says the limits are in effect. A server must be off, and a
 *  feature that is on must be one known to be harmless. */
export function limitsHold(
  features: ReadonlyMap<string, boolean>,
  servers: ReadonlyMap<string, boolean>,
  config: Readonly<Record<string, unknown>>,
): boolean {
  const featuresOff = [...features].every(
    ([name, on]) => !on || name === KEPT_FEATURE || STUCK_ON.has(name),
  );
  const settingsHold = Object.entries(SETTINGS).every(([name, value]) => config[name] === value);
  const serversOff = ![...servers.values()].includes(true);
  return featuresOff && features.get(KEPT_FEATURE) === true && serversOff && settingsHold;
}

/** The limits as `-c` arguments, for the questions asked of the Codex CLI. */
export function limitArguments({ features, mcp_servers }: CodexLimits): string[] {
  const table = (entries: string[]): string => `{${entries.join(",")}}`;
  // JSON's string escapes are TOML's.
  const flags = Object.keys(features).map((name) => `${JSON.stringify(name)}=false`);
  const servers = Object.keys(mcp_servers).map((name) => `${JSON.stringify(name)}={enabled=false}`);
  return [
    ...(flags.length > 0 ? ["-c", `features=${table(flags)}`] : []),
    ...(servers.length > 0 ? ["-c", `mcp_servers=${table(servers)}`] : []),
    ...Object.entries(SETTINGS).flatMap(([name, v]) => ["-c", `${name}=${JSON.stringify(v)}`]),
  ];
}

export function codexConfig(limits: CodexLimits): Record<string, unknown> {
  return {
    ...limits,
    ...SETTINGS,
    developer_instructions:
      "You work inside Tandem, a document editor. Use only the Tandem tools. You have no commands and no files: do not try to run or patch anything.",
  };
}

/** Of the user's `CODEX_*` variables only where Codex lives and how it signs in. */
const KEPT_CODEX_ENV = /^CODEX_(?:HOME|API_KEY|ACCESS_TOKEN)$/i;
/** What codex-acp itself reads; Tandem's to set, or nobody's. */
const ADAPTER_ENV =
  /^(?:INITIAL_AGENT_MODE|MODEL_PROVIDER|DEFAULT_AUTH_REQUEST|DISABLE_MCP_CONFIG_FILTERING|APP_SERVER_LOGS)$/i;

/** The environment both for the agent and for the questions asked before it. */
export function codexEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const drop = (name: string) =>
    ADAPTER_ENV.test(name) || (/^CODEX_/i.test(name) && !KEPT_CODEX_ENV.test(name));
  return { ...agentEnv(base, drop), CODEX_EXEC_SERVER_URL: "none" };
}
