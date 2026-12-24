/**
 * Shared wire contract for managed ACP agents (OpenCode v1, ADR-060).
 *
 * Every `/api/acp/*` route constant lives here so server routes,
 * `api-body-preparse.ts`, client hooks, and `api-body-limit.test.ts` share
 * one source of truth.
 */

/**
 * Managed OpenCode via Agent Client Protocol (ACP, #2764, ADR-060): on since 1.2.
 *
 * This literal is the release truth. `tsup.config.ts` injects it into the
 * server and cli bundles as `__ACP_ENABLED__` (read by `src/server/acp/acp-flag.ts`),
 * so a release build ignores `TANDEM_ACP`. Claude stays the agent until the
 * user picks OpenCode in Settings.
 */
export const ACP_ENABLED = true;

/** Desktop-only per-launch shared secret env var (ADR-060 D5) — stripped by `childEnv()`. */
export const TANDEM_DESKTOP_ACP_TOKEN_ENV = "TANDEM_DESKTOP_ACP_TOKEN";
/** HTTP header carrying the desktop per-launch ACP secret on Tauri sidecars (ADR-060 D5). */
export const TANDEM_DESKTOP_ACP_HEADER = "x-tandem-desktop-acp-token";
/** HTTP header that marks an MCP connection as the managed agent's current run. */
export const TANDEM_ACP_HANDLE_HEADER = "x-tandem-acp-handle";

// --- API paths ---------------------------------------------------------------

export const API_ACP_STATUS = "/api/acp/status";
export const API_ACP_START = "/api/acp/start";
export const API_ACP_STOP = "/api/acp/stop";
export const API_ACP_RELAUNCH = "/api/acp/relaunch";
export const API_ACP_CANCEL = "/api/acp/cancel";
export const API_ACP_PERMISSIONS = "/api/acp/permissions";
export const API_ACP_PERMISSIONS_STREAM = "/api/acp/permissions/stream";
export const API_ACP_PERMISSIONS_DECIDE = "/api/acp/permissions/decide";
export const API_ACP_MANAGED_AGENT = "/api/acp/managed-agent";
export const API_ACP_SETTINGS = "/api/acp/settings";

// --- Managed agent selector --------------------------------------------------

export type ManagedAgentKind = "claude" | "opencode";

export interface ManagedAgentResponse {
  agent: ManagedAgentKind;
}

export interface ManagedAgentRequest {
  agent: ManagedAgentKind;
}

// --- ACP settings ------------------------------------------------------------

export type AcpStartMode = "auto" | "on-click" | "off";

export interface AcpSettings {
  startMode: AcpStartMode;
  idleTimeoutMs: number;
}

export interface AcpSettingsPatch {
  startMode?: AcpStartMode;
  idleTimeoutMs?: number;
}

// --- ACP status --------------------------------------------------------------

export type AcpSupervisorState =
  | "stopped"
  | "starting"
  | "ready"
  | "busy"
  | "error"
  | "unlicensed"
  | "unavailable";

export type AcpErrorCode =
  | "cli-missing"
  | "cli-unusable"
  /** npm put OpenCode's package in place, but not the program inside it. */
  | "install-unfinished"
  | "reaper-missing"
  /** Only the desktop app ships what runs the agent. */
  | "needs-desktop-app"
  | "auth-required"
  /** The agent's model provider says a limit is reached or credit is gone. */
  | "usage-limit"
  | "handshake-failed"
  | "protocol-error"
  | "crashed"
  | "unlicensed"
  | "spawn-failed"
  /** A version of the agent Tandem has not been built for. */
  | "unsupported-version"
  /** The agent did not take the limits Tandem gave it, so it was stopped. */
  | "policy-not-applied"
  /** It started but never connected back to Tandem. */
  | "bind-failed"
  /** It would not exit, so no other agent may start. */
  | "stop-failed"
  /** Tandem's empty folder for the agent has something in it. */
  | "workdir-not-empty";

export interface AcpStatusResponse {
  enabled: boolean;
  managedAgent: ManagedAgentKind;
  agentKind: "opencode";
  state: AcpSupervisorState;
  agentName?: string;
  startMode: AcpStartMode;
  pendingPermissionCount: number;
  lastError?: AcpErrorCode;
  lastErrorDetail?: string;
  /** License refusal metadata when state === "unlicensed" (ADR-060). */
  refusal?: {
    reason: "unlicensed" | "unverifiable";
    message: string;
    buyUrl?: string;
  };
}

// --- ACP permissions (ADR-060 D6) --------------------------------------------

/** "Always allow" is never offered: it would be saved in the agent's own config. */
export type AcpPermissionOptionKind = "allow_once" | "reject_once" | "reject_always";

export interface AcpPermissionOptionView {
  optionId: string;
  kind: AcpPermissionOptionKind;
}

/** Why a card has no working Allow. */
export type AcpPermissionBlock =
  /** The agent has not said yet what exactly it wants to do. */
  | "waiting-for-details"
  /** More text than a person can check on a card. */
  | "too-long"
  /** What it would act on is not open in Tandem, or was not named. */
  | "unknown-target"
  /** It sent something Tandem's tool does not know. */
  | "unknown-argument"
  /** The agent described the same call in two different ways. */
  | "details-disagree";

/** What the call acts on, looked up by Tandem and never taken from the agent. */
export interface AcpPermissionTarget {
  /** A file name, or who wrote the comment. */
  name: string;
  /** The file's full path, or the comment's text. */
  detail?: string;
}

/** One argument of the call, whole. Hidden characters are shown as tokens. */
export interface AcpPermissionField {
  name: string;
  value: string;
}

export interface AcpPermissionRequestView {
  requestId: string;
  /** The Tandem tool, e.g. `tandem_edit`. */
  tool: string;
  target?: AcpPermissionTarget;
  fields: AcpPermissionField[];
  /** The agent's own words for the call; never what the decision rests on. */
  agentTitle?: string;
  /** Set while Allow is refused. */
  blocked?: AcpPermissionBlock;
  /** Names exactly what is shown; an Allow must send it back. */
  digest: string;
  options: AcpPermissionOptionView[];
  createdAt: number;
  expiresAt: number;
}

export interface AcpPermissionsListResponse {
  /** The one card being asked about, or none. */
  pending: AcpPermissionRequestView[];
  /** How many more are queued behind it. */
  waiting: number;
}

export interface AcpPermissionDecisionRequest {
  requestId: string;
  outcome: "selected" | "cancelled";
  optionId?: string;
  /** The card's digest; required to allow. */
  digest?: string;
}

export interface AcpPermissionDecisionResponse {
  ok: true;
  requestId: string;
}

export const ERROR_CODE_ACP_DISABLED = "ACP_DISABLED";
export const ERROR_CODE_ACP_LICENSE_REQUIRED = "LICENSE_REQUIRED";
export const ERROR_CODE_ACP_PERMISSION_NOT_FOUND = "PERMISSION_NOT_FOUND";
export const ERROR_CODE_ACP_INVALID_OPTION = "INVALID_OPTION";
export const ERROR_CODE_ACP_NOT_SELECTED = "ACP_NOT_SELECTED";
export const ERROR_CODE_ACP_STOP_FAILED = "ACP_STOP_FAILED";
