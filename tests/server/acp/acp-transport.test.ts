import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";

import {
  AcpRpcError,
  createAcpTransport,
  JSONRPC_METHOD_NOT_FOUND,
  MAX_LINE_BYTES,
} from "../../../src/server/acp/transport.js";

describe("ACP transport (NDJSON JSON-RPC 2.0)", () => {
  it("enforces 4 MiB pre-split line cap without parsing oversized frames", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let overflowed = false;
    const tx = createAcpTransport({
      stdin,
      stdout,
      handlers: {
        onNotification: () => {},
        onRequest: async () => null,
        onProtocolOverflow: () => {
          overflowed = true;
        },
      },
    });

    const huge = "x".repeat(MAX_LINE_BYTES + 128);
    stdout.write(huge);
    await new Promise((r) => setImmediate(r));
    expect(tx.isClosed()).toBe(true);
    expect(overflowed).toBe(true);
  });

  it("handles chunked NDJSON, skips non-JSON stdout noise, and returns -32601 for unsupported methods", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const written: string[] = [];
    stdin.on("data", (chunk: Buffer) => written.push(chunk.toString("utf8")));

    const notifications: Array<{ method: string; params: unknown }> = [];
    const tx = createAcpTransport({
      stdin,
      stdout,
      handlers: {
        onNotification: (method, params) => notifications.push({ method, params }),
        onRequest: async (method) => {
          throw new AcpRpcError(JSONRPC_METHOD_NOT_FOUND, `Unsupported: ${method}`);
        },
        onProtocolOverflow: () => {},
      },
    });

    // Non-JSON noise line + split notification + inbound unsupported request
    stdout.write("WARN: banner line on stdout\n");
    stdout.write('{"jsonrpc":"2.0","method":"session/update",');
    stdout.write('"params":{"hello":true}}\n');
    stdout.write('{"jsonrpc":"2.0","id":"r1","method":"fs/read_text_file","params":{}}\n');

    await new Promise((r) => setTimeout(r, 25));
    expect(notifications).toEqual([{ method: "session/update", params: { hello: true } }]);

    const replyLine = written.join("").trim();
    const reply = JSON.parse(replyLine) as { id: string; error: { code: number } };
    expect(reply.id).toBe("r1");
    expect(reply.error.code).toBe(JSONRPC_METHOD_NOT_FOUND);
    tx.close("done");
  });
});
