import { agentEnv } from "./agent-env.js";

/**
 * The limits Tandem starts Codex with (ADR-060), measured on codex 0.165
 * to 0.181 with codex-acp 2.17.0.
 *
 * As for OpenCode, the first of three layers: Tandem refuses every request that
 * is not for one of its own tools, and `sessions/acp-tool-gate.ts` holds.
 *
 * - No execution environment (`CODEX_EXEC_SERVER_URL=none`). `apply_patch` can
 *   not be switched off and reads its target before it asks, so refusing the
 *   request would come too late. Without an environment it reads nothing.
 * - Every feature off but one. A list of names to switch off would miss what
 *   the next release adds.
 * - Every MCP server of the user's off, a plugin's included, which the plugins
 *   feature being off keeps out as well. One their config approves would run
 *   without asking anybody.
 * - Web search off, and no instructions read from files.
 *
 * `CODEX_CONFIG` is not the top layer: a company's managed config wins over it.
 * So `codex.ts` asks Codex itself, at every start, what is in effect.
 *
 * No version is refused for being new (Bryan, 2026-12-29). What a release adds
 * is asked of that release, never read from a list of versions kept here.
 */

/** The oldest Codex these limits were seen to hold on. */
export const OLDEST_CODEX = "0.165";

/** Only what is known to be older. A version that cannot be read may start, and
 *  so may 0.0, which is what a Codex somebody built from source says. */
export function isTooOldCodex(version: string): boolean {
  const [, major, minor] = /\bcodex(?:-cli)?\s+v?(\d+)\.(\d+)\./.exec(version) ?? [];
  if (major === undefined || (major === "0" && minor === "0")) return false;
  const [oldestMajor, oldestMinor] = OLDEST_CODEX.split(".").map(Number);
  return Number(major) === oldestMajor ? Number(minor) < oldestMinor : Number(major) < oldestMajor;
}

/** Without it every MCP call fails. */
const KEPT_FEATURE = "tool_call_mcp_elicitation";

/** On whatever is asked, or a drawing on the screen. None gives the model a
 *  tool here, so it does not matter whose setting turned one on. */
const HARMLESS: ReadonlySet<string> = new Set([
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

/** These act without asking Tandem. Asked about only when Codex cannot say
 *  whose setting turned a feature on. */
const ACTING: ReadonlySet<string> = new Set([
  "apps",
  "browser_use",
  "code_mode",
  "computer_use",
  "guardian_approval",
  "hooks",
  "image_generation",
  "memories",
  "multi_agent",
  "plugins",
  "shell_tool",
]);

/** `codex features list`: a name, a stage of one or more words, true or false.
 *  Any other line, such as a heading, is not a feature. One that says true or
 *  false of something without a name might be, and passing it over would leave
 *  that feature on unseen. */
export function parseFeatures(listed: string): Map<string, boolean> {
  const features = new Map<string, boolean>();
  for (const line of listed.split(/\r?\n/)) {
    const [, name, on] = /^(?:(\w[\w.-]*)\s)?(?:.*\s)?(true|false)\s*$/.exec(line) ?? [];
    if (on === undefined) continue;
    if (name === undefined) throw new Error("a feature without a name");
    features.set(name, on === "true");
  }
  // Nothing could be switched off then.
  if (features.size === 0) throw new Error("no features");
  return features;
}

/** `codex mcp list --json`, names and switches only: the rest can hold secrets. */
export function parseServers(listed: string): Map<string, boolean> {
  return new Map(rowsOf(listed).map((row) => [row.name, row.enabled !== false]));
}

interface ServerRow {
  name: string;
  enabled?: unknown;
  transport?: { type?: unknown } | null;
}

function rowsOf(listed: string): ServerRow[] {
  const rows: unknown = JSON.parse(listed);
  if (!Array.isArray(rows)) throw new Error("not a list");
  if (rows.some((row) => typeof row?.name !== "string")) throw new Error("a server without a name");
  return rows;
}

/** A server switched off, leading nowhere should a Codex start it all the same.
 *  Without either address Codex refuses the config when only a plugin brings the
 *  server, and with the kind the user's entry does not have it refuses it too. */
type SwitchedOff = { enabled: false; command?: string; url?: string };
const NOWHERE: ReadonlyMap<unknown, Partial<SwitchedOff>> = new Map([
  ["stdio", { command: "/none.invalid/none" }],
  ["streamable_http", { url: "https://none.invalid/" }],
]);

/** The same list, as what to switch off. */
export function serversOff(listed: string): Record<string, SwitchedOff> {
  return Object.fromEntries(
    rowsOf(listed).map(({ name, transport }) => [
      name,
      { enabled: false as const, ...NOWHERE.get(transport?.type) },
    ]),
  );
}

export interface CodexLimits {
  features: Record<string, boolean>;
  mcp_servers: Record<string, SwitchedOff>;
}

/** What to switch off, by the names this Codex and this config have. */
export function codexLimits(
  features: Iterable<string>,
  mcp_servers: CodexLimits["mcp_servers"],
): CodexLimits {
  return {
    features: Object.fromEntries([...features].map((name) => [name, name === KEPT_FEATURE])),
    mcp_servers,
  };
}

/** The same for every Codex. A company's config can win over these too. */
const SETTINGS = { web_search: "disabled", project_doc_max_bytes: 0 } as const;

/** What Codex says is in effect with the limits applied. */
export interface CodexInEffect {
  features: ReadonlyMap<string, boolean>;
  servers: ReadonlyMap<string, boolean>;
  config: Readonly<Record<string, unknown>>;
  /** What settings other than Tandem's make of features, under the names those
   *  settings use. */
  decidedElsewhere: ReadonlyMap<string, boolean>;
  /** Whether Codex told all of that. */
  saysWhoDecided: boolean;
}

/** The features that are on and are not known to be harmless. */
export function leftOn(features: ReadonlyMap<string, boolean>): string[] {
  return [...features.keys()].filter(
    (name) => features.get(name) === true && name !== KEPT_FEATURE && !HARMLESS.has(name),
  );
}

/** Whether somebody's setting, and not Codex itself, turned this feature on. */
function turnedOn(name: string, now: CodexInEffect): boolean {
  const { features, decidedElsewhere, saysWhoDecided } = now;
  if (!saysWhoDecided && ACTING.has(name)) return true;
  return [...decidedElsewhere].some(([other, on]) => {
    if (!on) return false;
    // `a.b` is a setting of feature `a`, or a feature of its own.
    const known = features.has(other) ? other : other.split(".")[0];
    // Codex still takes old names and lists the new one, so one that is not
    // listed may be about any feature.
    return known === name || !features.has(known);
  });
}

/** Whether the limits are in effect. What Codex keeps on by itself is no reason
 *  to refuse a release; what a setting turns on against Tandem is. */
export function limitsHold(now: CodexInEffect): boolean {
  const { features, servers, config, decidedElsewhere } = now;
  // Its MCP calls would fail. A release that made it permanent may list it as off.
  const cannotAsk =
    features.get(KEPT_FEATURE) === false && decidedElsewhere.get(KEPT_FEATURE) === false;
  // About an instructions file in the agent's own folder, which is empty.
  const docBytes = config.project_doc_max_bytes ?? SETTINGS.project_doc_max_bytes;
  return (
    !cannotAsk &&
    !leftOn(features).some((name) => turnedOn(name, now)) &&
    ![...servers.values()].includes(true) &&
    config.web_search === SETTINGS.web_search &&
    docBytes === SETTINGS.project_doc_max_bytes
  );
}

/** The limits as arguments, for the questions asked of the Codex CLI. Its `-c`
 *  does not take every feature there is; `--disable` does, and so does the
 *  `CODEX_CONFIG` the agent itself is started with. */
export function limitArguments({ features, mcp_servers }: CodexLimits): string[] {
  // JSON's string escapes are TOML's.
  const servers = Object.entries(mcp_servers).map(([name, off]) => {
    const fields = Object.entries(off).map(([key, value]) => `${key}=${JSON.stringify(value)}`);
    return `${JSON.stringify(name)}={${fields.join(",")}}`;
  });
  return [
    ...Object.entries(features).flatMap(([name, on]) => [on ? "--enable" : "--disable", name]),
    ...(servers.length > 0 ? ["-c", `mcp_servers={${servers.join(",")}}`] : []),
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
