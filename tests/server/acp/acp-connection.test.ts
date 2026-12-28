import type { Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { installAgentSeam, resetAgentSeamForTests } from "../../../src/server/acp/agent-seam.js";
import {
  closeMcpSession,
  mcpSessionOwnerIdsForTests,
  startMcpServerHttp,
} from "../../../src/server/mcp/server.js";
import { resetOwnershipForTests } from "../../../src/server/ownership/test-seams.js";
import { TANDEM_OWNER_ID } from "../../../src/server/ownership/types.js";
import {
  ACP_UNBOUND_GRACE_MS,
  endAcpSpawn,
  MAX_ACP_CONNECTIONS,
  registerAcpSpawn,
  resetAcpHandleBindForTests,
} from "../../../src/server/sessions/acp-handle-bind.js";
import { TANDEM_ACP_HANDLE_HEADER } from "../../../src/shared/acp/contract.js";
import { allocPort } from "../../helpers/alloc-port.js";

/** The managed agent's connection through the real `POST /mcp` (ADR-060). */

let server: Server;
let url: string;

beforeEach(async () => {
  vi.stubEnv("TANDEM_ACP", "1");
  // The owner record these tests read exists only with ownership on.
  vi.stubEnv("TANDEM_OWNERSHIP", "1");
  vi.spyOn(console, "error").mockImplementation(() => {});
  installAgentSeam();
  const port = await allocPort();
  url = `http://127.0.0.1:${port}/mcp`;
  server = await startMcpServerHttp(port, "127.0.0.1");
});

afterEach(async () => {
  await closeMcpSession();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  resetAcpHandleBindForTests();
  resetAgentSeamForTests();
  resetOwnershipForTests();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const post = (body: object, headers: Record<string, string> = {}) =>
  fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }),
  });

const initialize = (handle?: string) =>
  post(
    {
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "opencode", version: "1.0.0" },
      },
    },
    handle ? { [TANDEM_ACP_HANDLE_HEADER]: handle } : {},
  );

async function connect(handle?: string): Promise<string> {
  const res = await initialize(handle);
  expect(res.status).toBe(200);
  await res.text();
  return res.headers.get("mcp-session-id") ?? "";
}

const call = async (id: string, name: string, args: object = {}) => {
  const params = { name, arguments: args };
  const res = await post({ method: "tools/call", params }, { "mcp-session-id": id });
  return { status: res.status, text: await res.text() };
};

/** Of the connection made last. */
const newestOwner = () => mcpSessionOwnerIdsForTests().at(-1);

describe("the managed agent's connection", () => {
  it("answers as Tandem's own agent, and first binds once it has that record", async () => {
    let atBind: string | undefined;
    const { handle } = registerAcpSpawn({
      onFirstBind: () => {
        atBind = newestOwner();
      },
    });
    await connect(handle);
    expect(newestOwner()).toBe(TANDEM_OWNER_ID);
    expect(atBind).toBe(TANDEM_OWNER_ID);
    await connect();
    expect(newestOwner()).not.toBe(TANDEM_OWNER_ID);
  });

  it("runs the free tools and stops the others before they reach the tool", async () => {
    const id = await connect(registerAcpSpawn().handle);
    expect((await call(id, "tandem_status")).text).toContain("mode");
    const edit = await call(id, "tandem_edit", { documentId: "d", from: 0, to: 0, newText: "x" });
    expect(edit.text).toContain("has not allowed this tandem_edit call");
    // The same call from an app the user connected is judged by that app.
    const other = await connect();
    const theirs = await call(other, "tandem_edit", { documentId: "d", from: 0, to: 0 });
    expect(theirs.text).not.toContain("has not allowed");
  });

  it("refuses any other handle instead of taking it for another app", async () => {
    const first = registerAcpSpawn();
    registerAcpSpawn();
    for (const handle of [first.handle, "acp_nonsense", `acp_${"0".repeat(32)}`]) {
      expect((await initialize(handle)).status).toBe(403);
    }
    expect(mcpSessionOwnerIdsForTests()).toEqual([]);
  });

  it("keeps its connection while another client opens one after another", async () => {
    const onUnbound = vi.fn();
    const id = await connect(registerAcpSpawn({ onUnbound }).handle);
    for (let i = 0; i < 40; i++) await connect();
    expect((await call(id, "tandem_status")).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, ACP_UNBOUND_GRACE_MS + 200));
    expect(onUnbound).not.toHaveBeenCalled();
  });

  it("ends every connection with the run, and refuses more than it could need", async () => {
    const spawn = registerAcpSpawn();
    const id = await connect(spawn.handle);
    for (let n = 1; n < MAX_ACP_CONNECTIONS; n++) await connect(spawn.handle);
    expect((await initialize(spawn.handle)).status).toBe(403);
    endAcpSpawn(spawn);
    await vi.waitFor(() => expect(mcpSessionOwnerIdsForTests()).toEqual([]));
    expect((await call(id, "tandem_status")).text).not.toContain('"mode"');
    expect((await initialize(spawn.handle)).status).toBe(403);
  });

  it("means nothing while the agent ships dark", async () => {
    vi.stubEnv("TANDEM_ACP", "");
    await connect(registerAcpSpawn().handle);
    expect(newestOwner()).not.toBe(TANDEM_OWNER_ID);
  });
});
