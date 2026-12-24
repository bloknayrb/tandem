import type { AcpErrorCode } from "../../../shared/acp/contract.js";
import type { AcpHttpMcpServer } from "../protocol.js";
import type { AcpModelRetry, AcpProviderRefusal } from "../turns.js";

/**
 * Adapter seam for ACP-compatible agents (ADR-060). Only OpenCode exists; the
 * process, turns, waking and cards know nothing about it beyond this.
 */

/** What this run of the agent is given. Every value is new for each spawn. */
export interface AcpSpawnContext {
  /** Tandem's `/mcp` address, as the listener actually bound it. */
  mcpUrl: string;
  acpHandle: string;
  /** The name Tandem's MCP server has in this run. */
  serverName: string;
  /** The agent profile that carries Tandem's limits in this run. */
  agentName: string;
  /** An empty folder Tandem owns. */
  workdir: string;
  env: NodeJS.ProcessEnv;
}

export type AcpLaunchResolution =
  | {
      ok: true;
      command: string;
      args: string[];
      env: NodeJS.ProcessEnv;
      /** Values in `args` or `env` that must never be shown or logged. */
      secrets: string[];
    }
  | { ok: false; code: AcpErrorCode; detail: string };

/** A `session/new` answer, or a later update. */
export interface AcpAgentReport {
  sessionUpdate?: string;
  configOptions?: Array<{ id: string; currentValue?: unknown }>;
  currentModeId?: string;
}

export interface AcpAgentAdapter {
  readonly kind: "opencode";
  readonly displayName: string;
  /** Find the program and build its command line and environment. */
  resolveLaunch(ctx: AcpSpawnContext): Promise<AcpLaunchResolution>;
  /** What the agent takes settings or plugins from in a folder it works under. */
  readonly projectFiles: readonly string[];
  /**
   * Whether what the agent just reported says it runs under Tandem's limits:
   * undefined when it says nothing about that. A session must say yes.
   */
  limitsApply(report: AcpAgentReport, ctx: AcpSpawnContext): boolean | undefined;
  mcpServer(ctx: AcpSpawnContext): AcpHttpMcpServer;
  /** The Tandem tool a tool call names, or null when it is not one of ours. */
  tandemTool(call: { title?: string; name?: string }, serverName: string): string | null;
  /** A tool call that only tells the model its call was wrong. */
  isHarmlessTool(call: { title?: string; name?: string }): boolean;
  classifyExit(stderrTail: string): AcpErrorCode;
  /** What a failed turn's error means; total, whatever the agent sent. */
  classifyTurnError(err: unknown): AcpProviderRefusal | "error";
  /** The agent's report that it is asking its model again, or null. */
  modelRetry(update: Record<string, unknown>): AcpModelRetry | null;
}
