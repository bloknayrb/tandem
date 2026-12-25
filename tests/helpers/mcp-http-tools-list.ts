import { expect } from "vitest";

/**
 * `tools/list` over real HTTP, against a server started with
 * `startMcpServerHttp`.
 *
 * For suites that must see the PRODUCTION tool list: `createMcpServer` wraps
 * the SDK's `tools/list` handler (`schema-dialect.ts`) and registers every
 * tool group, so a test that assembled its own `McpServer` from a few
 * `register*Tools` calls would pass whether or not the factory does either.
 */

const MCP_ACCEPT = "application/json, text/event-stream";

export interface ListedTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

/**
 * The transport answers with SSE, so the JSON-RPC payload is a `data:` line.
 *
 * Matched by request id rather than by taking the first frame: only one frame
 * rides this stream today, but a notification interleaved on it would otherwise
 * be parsed as the response and surface as a TypeError on `.tools` instead of a
 * readable failure.
 */
export function parseRpc(body: string, id: number): Record<string, unknown> {
  const frames = body
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("data:"))
    .map((l) => JSON.parse(l.slice("data:".length).trim()) as Record<string, unknown>);
  const match = frames.find((f) => f.id === id);
  expect(match, `no JSON-RPC frame with id ${id} in ${body}`).toBeDefined();
  return match as Record<string, unknown>;
}

export interface RpcAnswer {
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** Sends one request on an initialized session; `initialize` is the handshake's result. */
export type RawMcpSession = ((
  method: string,
  params: Record<string, unknown>,
) => Promise<RpcAnswer>) & { initialize: unknown };

/** Initialize a session on `baseUrl` with plain `fetch`, no SDK client between. */
export async function openRawMcpSession(
  baseUrl: string,
  protocolVersion = "2025-11-25",
): Promise<RawMcpSession> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: MCP_ACCEPT,
  };
  const post = (message: Record<string, unknown>) =>
    fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", ...message }),
    });

  const init = await post({
    id: 1,
    method: "initialize",
    params: {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: "raw-session-test", version: "1.0.0" },
    },
  });
  const sessionId = init.headers.get("mcp-session-id") ?? "";
  const handshake = parseRpc(await init.text(), 1) as RpcAnswer;
  expect(sessionId).not.toBe("");
  headers["mcp-session-id"] = sessionId;
  await post({ method: "notifications/initialized" }).then((r) => r.text());

  let nextId = 2;
  return Object.assign(
    async (method: string, params: Record<string, unknown>) => {
      const id = nextId++;
      const res = await post({ id, method, params });
      return parseRpc(await res.text(), id) as RpcAnswer;
    },
    { initialize: handshake.result },
  );
}

/** Initialize a session on `baseUrl` and return its `tools/list` payload. */
export async function listToolsOverHttp(baseUrl: string): Promise<ListedTool[]> {
  const call = await openRawMcpSession(baseUrl, "2025-06-18");
  const rpc = await call("tools/list", {});
  expect(rpc.result, `tools/list returned no result: ${JSON.stringify(rpc)}`).toBeDefined();
  return (rpc.result as { tools: ListedTool[] }).tools;
}
