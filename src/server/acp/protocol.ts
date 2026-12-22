import { z } from "zod";
import type { AcpConfigOptionSummary } from "../../shared/acp/contract.js";

/**
 * Zod schemas for Agent Client Protocol (ACP) v1 JSON-RPC 2.0 over NDJSON stdio
 * (ADR-060; empirically verified against OpenCode v2.6.6 in Phase 0).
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
  agentCapabilities: z.record(z.string(), z.unknown()).optional(),
});

// --- Session new / resume result ---------------------------------------------

export const AcpConfigOptionSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  currentValue: z.string().optional(),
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

export const AcpToolCallLocationSchema = z.object({
  path: z.string(),
  line: z.number().int().optional(),
});

export const AcpContentBlockSchema = z.object({
  type: z.string(),
  text: z.string().optional(),
  path: z.string().optional(),
  oldText: z.string().optional(),
  newText: z.string().optional(),
});

export const AcpSessionUpdatePayloadSchema = z
  .object({
    sessionUpdate: z.string(),
    content: z.union([AcpContentBlockSchema, z.array(AcpContentBlockSchema)]).optional(),
    toolCallId: z.string().optional(),
    title: z.string().optional(),
    kind: z.string().optional(),
    status: z.string().optional(),
    rawInput: z.unknown().optional(),
    locations: z.array(AcpToolCallLocationSchema).optional(),
    configOptions: z.array(AcpConfigOptionSchema).optional(),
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
    kind: z.string().optional(),
    rawInput: z.unknown().optional(),
    content: z.array(AcpContentBlockSchema).optional(),
    locations: z.array(AcpToolCallLocationSchema).optional(),
  })
  .passthrough();

export const AcpRequestPermissionParamsSchema = z.object({
  sessionId: z.string().min(1),
  toolCall: AcpPermissionToolCallSchema,
  options: z.array(AcpPermissionOptionSchema),
});
export type AcpRequestPermissionParams = z.infer<typeof AcpRequestPermissionParamsSchema>;

// --- MCP server descriptors for session/new ----------------------------------
// Empirically verified in Phase 0 against OpenCode v2.6.6 (`sessions.rs:532`):
// stdio servers MUST OMIT `"type"` (any `"type"` key routes to HTTP remote!).

export interface AcpStdioMcpServer {
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
}

export interface AcpHttpMcpServer {
  type: "http";
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
}

export type AcpMcpServerSpec = AcpStdioMcpServer | AcpHttpMcpServer;

export function extractChunkText(update: z.infer<typeof AcpSessionUpdatePayloadSchema>): string {
  const { content } = update;
  if (!content) return "";
  if (Array.isArray(content)) {
    return content
      .filter((b) => b.type === "text" && typeof b.text === "string")
      .map((b) => b.text as string)
      .join("");
  }
  return content.type === "text" && typeof content.text === "string" ? content.text : "";
}

export const INITIALIZE_PARAMS = {
  protocolVersion: ACP_PROTOCOL_VERSION,
  clientInfo: { name: "tandem-editor", version: "1.0.0" },
  clientCapabilities: {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
  },
};

export function configOptionSummary(c: {
  id: string;
  name?: string;
  currentValue?: AcpConfigOptionSummary["currentValue"];
}): AcpConfigOptionSummary {
  return {
    id: c.id,
    name: c.name ?? c.id,
    ...(c.currentValue !== undefined ? { currentValue: c.currentValue } : {}),
  };
}
