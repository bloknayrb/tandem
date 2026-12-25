/**
 * What an MCP client sees that the SDK, not Tandem, decides (#1505).
 *
 * The move from SDK v1 to v2 changed three things on the wire that no other
 * suite read: a key on every tool in `tools/list`, the text of a refused
 * argument, and the shape of the answer to an unknown tool. Each is harmless,
 * but none was visible until the two versions were compared by hand. These
 * assertions make the next SDK upgrade say so itself. They pin shapes, not
 * Tandem's own tool text, so editing a tool never touches this file.
 */
import type { Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeMcpSession, startMcpServerHttp } from "../../src/server/mcp/server.js";
import { allocPort } from "../helpers/alloc-port.js";
import { setupMcpServer } from "../helpers/mcp-harness.js";
import { openRawMcpSession } from "../helpers/mcp-http-tools-list.js";

describe("the SDK-decided half of the wire", () => {
  let httpServer: Server;
  let call: Awaited<ReturnType<typeof openRawMcpSession>>;

  beforeEach(async () => {
    const port = await allocPort();
    httpServer = await startMcpServerHttp(port, "127.0.0.1");
    call = await openRawMcpSession(`http://127.0.0.1:${port}`);
  });

  afterEach(async () => {
    await closeMcpSession();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  it("a listed tool carries only these keys", async () => {
    const { result } = await call("tools/list", {});
    const tools = (result as { tools: Array<Record<string, unknown>> }).tools;
    const keys = new Set(tools.flatMap((tool) => Object.keys(tool)));
    expect([...keys].sort()).toEqual([
      "annotations",
      "description",
      "inputSchema",
      "name",
      "outputSchema",
    ]);
  });

  it("bad arguments are a tool result with isError, naming the argument", async () => {
    const { result, error } = await call("tools/call", {
      name: "tandem_edit",
      arguments: { from: 0, to: 1 },
    });
    expect(error).toBeUndefined();
    const { isError, content } = result as { isError: boolean; content: Array<{ text: string }> };
    expect(isError).toBe(true);
    expect(content[0].text).toMatch(
      /^Input validation error: Invalid arguments for tool tandem_edit: .*\bnewText\b/s,
    );
  });

  it("an unknown tool is a JSON-RPC error, not a tool result", async () => {
    const { result, error } = await call("tools/call", { name: "tandem_nope", arguments: {} });
    expect(result).toBeUndefined();
    expect(error).toMatchObject({ code: -32602 });
    expect(error?.message).toContain("tandem_nope");
  });

  it("the handshake still negotiates the protocol version clients use today", async () => {
    expect(call.initialize).toMatchObject({
      protocolVersion: "2025-11-25",
      capabilities: { tools: { listChanged: true } },
    });
  });
});

it("a tool whose body throws answers isError with the message", async () => {
  const { client, close } = await setupMcpServer([
    (server) =>
      server.tool("boom", "Throws.", {}, async () => {
        throw new Error("kaput");
      }),
  ]);
  try {
    const result = await client.callTool({ name: "boom", arguments: {} });
    expect(result).toMatchObject({ isError: true, content: [{ type: "text", text: "kaput" }] });
  } finally {
    await close();
  }
});
