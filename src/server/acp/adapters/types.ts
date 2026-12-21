import type { AcpErrorCode } from "../../../shared/acp/contract.js";
import type { AcpMcpServerSpec } from "../protocol.js";

/**
 * Adapter seam for ACP-compatible agents (ADR-060).
 * Only OpenCode is implemented in v1; future agents (Codex, Goose, etc.)
 * can implement this interface without changing the supervisor or transport.
 */

export interface AcpAdapterLaunchSpec {
  command: string;
  args: string[];
  envOverrides: Record<string, string>;
}

export type AcpLaunchResolution =
  | { ok: true; spec: AcpAdapterLaunchSpec }
  | { ok: false; code: AcpErrorCode; detail: string };

export interface AcpMcpConnectContext {
  mcpBaseUrl: string;
  acpHandle: string;
  stdioBridge?: { command: string; script: string } | null;
}

export interface AcpAgentAdapter {
  readonly kind: "opencode";
  readonly displayName: string;
  readonly agentRecordId: string;
  resolveLaunch(): AcpLaunchResolution;
  buildMcpServers(ctx: AcpMcpConnectContext): AcpMcpServerSpec[];
  classifyError(stderrTail: string, exitCode: number | null): AcpErrorCode;
}
