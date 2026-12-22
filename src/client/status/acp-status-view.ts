import {
  ACP_ENABLED,
  type AcpStatusResponse,
  type AcpSupervisorState,
} from "../../shared/acp/contract";

/**
 * Dedicated status-bar view model for a managed ACP agent (OpenCode v1, ADR-060).
 *
 * Returns `null` when `ACP_ENABLED` is false or when OpenCode is not the
 * active managed agent, so StatusBar behavior for Claude is 100% unchanged.
 */

export type AcpStatusTone = "active" | "busy" | "attention" | "muted" | "error";

export interface AcpStatusBadgeView {
  readonly label: string;
  readonly detail: string;
  readonly tone: AcpStatusTone;
  readonly pendingPermissions: number;
}

type StateView = Pick<AcpStatusBadgeView, "label" | "detail" | "tone">;

const stopped = (): StateView => ({
  label: "OpenCode stopped",
  detail: "Start OpenCode from Chat or Settings.",
  tone: "muted",
});

const STATE_VIEWS: Record<AcpSupervisorState, (status: AcpStatusResponse) => StateView> = {
  busy: () => ({
    label: "OpenCode working",
    detail: "OpenCode is answering your request.",
    tone: "busy",
  }),
  ready: () => ({
    label: "OpenCode ready",
    detail: "Managed OpenCode (ACP) is connected.",
    tone: "active",
  }),
  starting: () => ({
    label: "Starting OpenCode…",
    detail: "Launching managed OpenCode (ACP).",
    tone: "busy",
  }),
  unlicensed: (status) => ({
    label: "AI off",
    detail: status.refusal?.message ?? "Activate a Tandem license to use OpenCode.",
    tone: "muted",
  }),
  error: (status) => ({
    label: "OpenCode error",
    detail: status.lastErrorDetail ?? "OpenCode stopped unexpectedly.",
    tone: "error",
  }),
  stopped,
  unavailable: stopped,
};

export function acpStatusView(
  status: AcpStatusResponse | null,
  pendingPermissions: number,
  enabled: boolean = ACP_ENABLED,
): AcpStatusBadgeView | null {
  if (!enabled || !status || !status.enabled || status.managedAgent !== "opencode") {
    return null;
  }
  if (pendingPermissions > 0) {
    return {
      label: `OpenCode · ${pendingPermissions} permission${pendingPermissions === 1 ? "" : "s"}`,
      detail: "OpenCode is waiting for your permission decision in Chat.",
      tone: "attention",
      pendingPermissions,
    };
  }
  // A server from another version may send a state this client doesn't know.
  const view = Object.hasOwn(STATE_VIEWS, status.state) ? STATE_VIEWS[status.state] : stopped;
  return { ...view(status), pendingPermissions: 0 };
}
