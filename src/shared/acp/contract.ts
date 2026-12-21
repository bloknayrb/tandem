/**
 * Shared wire contract for managed ACP agents (OpenCode v1, ADR-060).
 *
 * Every `/api/acp/*` route constant lives here so server routes,
 * `api-body-preparse.ts`, client hooks, and `api-body-limit.test.ts` share
 * one source of truth.
 */

/**
 * Managed OpenCode via Agent Client Protocol (ACP, #2764, ADR-060): ships DARK.
 *
 * This literal is the release truth. `tsup.config.ts` injects it into the
 * server and cli bundles as `__ACP_ENABLED__` (read by `src/server/acp/acp-flag.ts`),
 * so release builds ignore `TANDEM_ACP` until cross-platform flip-blockers clear.
 */
export const ACP_ENABLED = false;

/** Desktop-only per-launch shared secret env var (ADR-060 D5) — stripped by `childEnv()`. */
export const TANDEM_DESKTOP_ACP_TOKEN_ENV = "TANDEM_DESKTOP_ACP_TOKEN";
/** HTTP header carrying the desktop per-launch ACP secret on Tauri sidecars (ADR-060 D5). */
export const TANDEM_DESKTOP_ACP_HEADER = "x-tandem-desktop-acp-token";
/** HTTP header binding a managed ACP child's MCP session to its ACP ownership record. */
export const TANDEM_ACP_HANDLE_HEADER = "x-tandem-acp-handle";

/** Forward `TANDEM_ACP_HANDLE` on loopback upstream requests only. */
export function applyAcpHandleHeader(
  baseUrl: string,
  env: Record<string, string | undefined>,
  headers: Record<string, string>,
): void {
  const handle = env.TANDEM_ACP_HANDLE;
  if (handle && /^http:\/\/(127\.0\.0\.1|\[::1\]|localhost)(:\d+)?(\/|$)/.test(baseUrl)) {
    headers[TANDEM_ACP_HANDLE_HEADER] = handle;
  }
}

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
export const API_ACP_WORKING_DIRECTORY = "/api/acp/working-directory";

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
  workingDirectory?: string;
}

export interface AcpSettingsPatch {
  startMode?: AcpStartMode;
  idleTimeoutMs?: number;
  workingDirectory?: string | null;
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
  | "reaper-missing"
  | "auth-required"
  | "handshake-failed"
  | "protocol-error"
  | "crashed"
  | "unlicensed"
  | "spawn-failed";

export interface AcpConfigOptionSummary {
  id: string;
  name: string;
  currentValue?: string;
}

export interface AcpStatusResponse {
  enabled: boolean;
  managedAgent: ManagedAgentKind;
  agentKind: "opencode";
  state: AcpSupervisorState;
  agentName?: string;
  agentVersion?: string;
  sessionId?: string;
  workingDirectory?: string;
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
  configOptions?: AcpConfigOptionSummary[];
}

// --- ACP permissions (ADR-060 D6) --------------------------------------------

/**
 * Only safe per-call / reject kinds are exposed in v1 (ADR-060 D6 omits
 * `allow_always` to avoid persisting broad shell/write rules in OpenCode's
 * global config).
 */
export type AcpPermissionOptionKind = "allow_once" | "reject_once" | "reject_always";

export interface AcpPermissionOptionView {
  optionId: string;
  kind: AcpPermissionOptionKind;
}

export interface AcpPermissionDiffView {
  path?: string;
  oldText?: string;
  newText?: string;
}

export interface AcpPermissionRequestView {
  requestId: string;
  toolCallId: string;
  title: string;
  toolKind?: string;
  commandPreview?: string;
  locations: string[];
  diffs: AcpPermissionDiffView[];
  options: AcpPermissionOptionView[];
  createdAt: number;
  expiresAt: number;
}

export interface AcpPermissionsListResponse {
  pending: AcpPermissionRequestView[];
}

export interface AcpPermissionDecisionRequest {
  requestId: string;
  outcome: "selected" | "cancelled";
  optionId?: string;
}

export interface AcpPermissionDecisionResponse {
  ok: true;
  requestId: string;
}

export const ERROR_CODE_ACP_DISABLED = "ACP_DISABLED";
export const ERROR_CODE_ACP_LICENSE_REQUIRED = "LICENSE_REQUIRED";
export const ERROR_CODE_ACP_PERMISSION_NOT_FOUND = "PERMISSION_NOT_FOUND";
export const ERROR_CODE_ACP_INVALID_OPTION = "INVALID_OPTION";
export const ERROR_CODE_ACP_INVALID_CWD = "INVALID_CWD";
