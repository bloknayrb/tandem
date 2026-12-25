/**
 * The channel shim stays on the session-based MCP protocol (#1505).
 *
 * Claude Code probes a stdio server with `server/discover` (MCP `2026-07-28`)
 * and falls back to `initialize` on an error answer. Channel messages are
 * server-to-client notifications, which that revision has no place for, so a
 * shim that started answering the probe would connect and then deliver nothing.
 */
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { allocPort } from "../helpers/alloc-port.js";

const ENTRY = fileURLToPath(new URL("../../src/channel/index.ts", import.meta.url));

let child: ChildProcessWithoutNullStreams | undefined;
afterEach(() => {
  child?.kill();
  child = undefined;
});

it("refuses server/discover, then completes the initialize it falls back to", async () => {
  // A port nothing listens on: the shim connects over stdio either way.
  const port = await allocPort();
  const shim = spawn(process.execPath, ["--import", "tsx", ENTRY], {
    env: { ...process.env, TANDEM_URL: `http://127.0.0.1:${port}` },
  });
  child = shim;
  const lines = createInterface({ input: shim.stdout })[Symbol.asyncIterator]();
  const ask = async (message: Record<string, unknown>) => {
    shim.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    return JSON.parse((await lines.next()).value as string) as {
      id: unknown;
      result?: { capabilities?: { experimental?: unknown } };
      error?: { code: number };
    };
  };

  const probe = await ask({
    id: 1,
    method: "server/discover",
    params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } },
  });
  expect(probe).toMatchObject({ id: 1, error: { code: -32601 } });

  const handshake = await ask({
    id: 2,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "claude-code", version: "2.1.355" },
    },
  });
  expect(handshake.result?.capabilities?.experimental).toEqual({ "claude/channel": {} });
}, 30_000);
