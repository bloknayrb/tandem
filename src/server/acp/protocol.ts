import { z } from "zod";

/**
 * Zod schemas for Agent Client Protocol (ACP) v1 JSON-RPC 2.0 over NDJSON stdio
 * (ADR-060; checked against OpenCode 1.19.6 and 2.6.6).
 */

export const ACP_PROTOCOL_VERSION = 1 as const;

export const JsonRpcIdSchema = z.union([z.string(), z.number().int()]);
export type JsonRpcId = z.infer<typeof JsonRpcIdSchema>;

export const JsonRpcErrorSchema = z.object({
  code: z.number().int(),
  message: z.string(),
  data: z.unknown().optional(),
});
export type JsonRpcError = z.infer<typeof JsonRpcErrorSchema>;

export const JsonRpcEnvelopeSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: JsonRpcIdSchema.optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: JsonRpcErrorSchema.optional(),
});
export type JsonRpcEnvelope = z.infer<typeof JsonRpcEnvelopeSchema>;

// --- Initialize result -------------------------------------------------------

export const AcpInitializeResultSchema = z.object({
  protocolVersion: z.number().int(),
  agentInfo: z
    .object({
      name: z.string(),
      version: z.string().optional(),
    })
    .optional(),
});

// --- Session new / resume result ---------------------------------------------

export const AcpConfigOptionSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  currentValue: z.unknown(),
});

export const AcpSessionNewResultSchema = z.object({
  sessionId: z.string().min(1),
  configOptions: z.array(AcpConfigOptionSchema).optional(),
});

// --- Session prompt result ---------------------------------------------------

export const AcpPromptResultSchema = z.object({
  stopReason: z.string().optional(),
});

// --- Session update notification ---------------------------------------------

/** Only what Tandem reads: a field checked here for nothing could drop the
 *  update that reports a tool the agent must not have. */
export const AcpSessionUpdatePayloadSchema = z
  .object({
    sessionUpdate: z.string(),
    toolCallId: z.string().optional(),
    title: z.string().optional(),
    /** The tool's own name (OpenCode 2.x sends it beside the title). */
    name: z.string().optional(),
    status: z.string().optional(),
    rawInput: z.unknown().optional(),
    configOptions: z.array(AcpConfigOptionSchema).optional(),
    currentModeId: z.string().optional(),
  })
  .passthrough();

export const AcpSessionUpdateParamsSchema = z.object({
  sessionId: z.string().min(1),
  update: AcpSessionUpdatePayloadSchema,
});
export type AcpSessionUpdateParams = z.infer<typeof AcpSessionUpdateParamsSchema>;

// --- Inbound session/request_permission --------------------------------------

export const AcpPermissionOptionSchema = z.object({
  optionId: z.string().min(1),
  name: z.string().optional(),
  kind: z.string(),
});

export const AcpPermissionToolCallSchema = z
  .object({
    toolCallId: z.string().min(1),
    title: z.string().optional(),
    name: z.string().optional(),
    rawInput: z.unknown().optional(),
  })
  .passthrough();

export const AcpRequestPermissionParamsSchema = z.object({
  sessionId: z.string().min(1),
  toolCall: AcpPermissionToolCallSchema,
  options: z.array(AcpPermissionOptionSchema),
  _meta: z.record(z.string(), z.unknown()).nullish(),
});
export type AcpRequestPermissionParams = z.infer<typeof AcpRequestPermissionParamsSchema>;

// --- MCP server descriptor for session/new -----------------------------------

export interface AcpHttpMcpServer {
  type: "http";
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
}

export const initializeParams = (more: Record<string, unknown> = {}) => ({
  protocolVersion: ACP_PROTOCOL_VERSION,
  clientInfo: { name: "tandem-editor", version: "1.0.0" },
  clientCapabilities: {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
    ...more,
  },
});
