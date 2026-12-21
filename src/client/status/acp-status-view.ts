import { ACP_ENABLED, type AcpStatusResponse } from "../../shared/acp/contract";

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
  switch (status.state) {
    case "busy":
      return {
        label: "OpenCode working",
        detail: "OpenCode is answering your request.",
        tone: "busy",
        pendingPermissions: 0,
      };
    case "ready":
      return {
        label: "OpenCode ready",
        detail: "Managed OpenCode (ACP) is connected.",
        tone: "active",
        pendingPermissions: 0,
      };
    case "starting":
      return {
        label: "Starting OpenCode…",
        detail: "Launching managed OpenCode (ACP).",
        tone: "busy",
        pendingPermissions: 0,
      };
    case "unlicensed":
      return {
        label: "AI off",
        detail: status.refusal?.message ?? "Activate a Tandem license to use OpenCode.",
        tone: "muted",
        pendingPermissions: 0,
      };
    case "error":
      return {
        label: "OpenCode error",
        detail: status.lastErrorDetail ?? "OpenCode stopped unexpectedly.",
        tone: "error",
        pendingPermissions: 0,
      };
    default:
      return {
        label: "OpenCode stopped",
        detail: "Start OpenCode from Chat or Settings.",
        tone: "muted",
        pendingPermissions: 0,
      };
  }
}
