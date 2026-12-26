import type { AcpAgentKind, AcpErrorCode } from "../../../shared/acp/contract.js";
import type { AcpRequestPermissionParams, AcpSessionUpdateParams } from "../protocol.js";
import type { AcpModelRetry, AcpProviderRefusal } from "../turns.js";

/**
 * Adapter seam for ACP-compatible agents (ADR-060): OpenCode and Codex. The
 * process, turns, waking and cards know nothing about either beyond this.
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

export interface AcpRefusal {
  ok: false;
  code: AcpErrorCode;
  detail: string;
}

export type AcpLaunchResolution =
  | {
      ok: true;
      command: string;
      args: string[];
      env: NodeJS.ProcessEnv;
      /** Values in `args` or `env` that must never be shown or logged. */
      secrets: string[];
      /** The agent's version, where its ACP side reports another. */
      version?: string;
      /** Asked once the session is open, before its first prompt: why it may
       *  not have one, or null. */
      recheck?: () => Promise<AcpRefusal | null>;
    }
  | AcpRefusal;

/** One tool call as far as the agent has described it. */
export interface AcpCall {
  /** Tandem's tool, or null when it is not one of ours. */
  readonly tool: string | null;
  /** Not ours, but it only tells the model something. */
  readonly harmless: boolean;
  /** What Tandem's tool would be given; undefined until the agent has said. */
  readonly args?: Record<string, unknown>;
  /** The agent's own words, which some agents name the tool in. */
  readonly title?: string;
  readonly name?: string;
}

/** What a permission request is about. */
export interface AcpAskedCall {
  readonly tool: string | null;
  /** Set when the request itself repeats them. */
  readonly args?: Record<string, unknown>;
}

export interface AcpAgentAdapter {
  readonly kind: AcpAgentKind;
  /** Find the program and build its command line and environment. `signal`
   *  fires when nobody wants this start any more. */
  resolveLaunch(ctx: AcpSpawnContext, signal: AbortSignal): Promise<AcpLaunchResolution>;
  /** Sent beside what Tandem tells every agent. */
  readonly clientCapabilities?: Record<string, unknown>;
  /** `_meta` of `session/new`. */
  readonly sessionMeta?: Record<string, unknown>;
  /** How long its first answer may take, for an agent that can need minutes. */
  readonly firstAnswerMs?: number;
  /** What the agent takes settings or plugins from in a folder it works under. */
  readonly projectFiles: readonly string[];
  /** The mode a session under Tandem's limits reports. */
  limitedMode(ctx: AcpSpawnContext): string;
  /** What is known of a call after this update, given what was known before. */
  readCall(
    update: AcpSessionUpdateParams["update"],
    before: AcpCall | undefined,
    serverName: string,
  ): AcpCall;
  readRequest(
    params: AcpRequestPermissionParams,
    known: AcpCall | undefined,
    serverName: string,
  ): AcpAskedCall;
  /** It asks before every tool, also those Tandem lets it use freely. */
  readonly asksForEverything?: boolean;
  /** A turn it ends as "cancelled" without being told to did not finish. */
  readonly cancelsByItself?: boolean;
  classifyExit(stderrTail: string): AcpErrorCode;
  /** Shown in place of what the agent itself says when it fails to start. */
  readonly errorDetail?: string;
  /** What a failed turn's error means; total, whatever the agent sent.
   *  `crashed`: the session is gone though the connection is not. */
  classifyTurnError(err: unknown): AcpProviderRefusal | "crashed" | "error";
  /** The agent's report that it is asking its model again, or null. */
  modelRetry?(update: Record<string, unknown>): AcpModelRetry | null;
}
