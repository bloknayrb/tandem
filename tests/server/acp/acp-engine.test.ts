import fs from "node:fs";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import express, { type NextFunction, type Request, type Response } from "express";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  isChatClaimedByAcp,
  markChatClaimedByAcp,
  resetAcpPeriodForTests,
} from "../../../src/server/acp/acp-period.js";
import { createOpenCodeAdapter } from "../../../src/server/acp/adapters/opencode.js";
import { registerAcpRoutes } from "../../../src/server/acp/api-routes.js";
import { verifyDesktopAcpToken } from "../../../src/server/acp/desktop-token.js";
import { resetManagedAgentForTests } from "../../../src/server/acp/managed-agent.js";
import { createAcpPermissionBroker } from "../../../src/server/acp/permissions.js";
import { createAcpSupervisor } from "../../../src/server/acp/supervisor.js";
import {
  AcpRpcError,
  createAcpTransport,
  JSONRPC_METHOD_NOT_FOUND,
  MAX_LINE_BYTES,
} from "../../../src/server/acp/transport.js";
import { resolveLauncherReaperPath } from "../../../src/server/launcher/reaper-path.js";
import { createOwnWindowPolicy } from "../../../src/server/models/own-window.js";
import {
  confirmAcpBind,
  endAcpSpawn,
  judgeAcpBind,
  registerAcpSpawn,
  resetAcpHandleBindForTests,
} from "../../../src/server/sessions/acp-handle-bind.js";
import {
  API_ACP_CANCEL,
  API_ACP_MANAGED_AGENT,
  API_ACP_PERMISSIONS,
  API_ACP_PERMISSIONS_DECIDE,
  API_ACP_PERMISSIONS_STREAM,
  API_ACP_RELAUNCH,
  API_ACP_SETTINGS,
  API_ACP_START,
  API_ACP_STATUS,
  API_ACP_STOP,
  API_ACP_WORKING_DIRECTORY,
  TANDEM_ACP_HANDLE_HEADER,
  TANDEM_DESKTOP_ACP_HEADER,
  TANDEM_DESKTOP_ACP_TOKEN_ENV,
} from "../../../src/shared/acp/contract.js";
import { allocPort } from "../../helpers/alloc-port.js";

const MOCK_AGENT_PATH = path.resolve(import.meta.dirname, "../../helpers/mock-acp-agent.mjs");

/**
 * Whether a reaper that can run is built. A fresh clone holds none, or an empty
 * file standing in for the desktop bundle's. CI's `check` job builds one and
 * sets TANDEM_REQUIRE_REAPER, so there a missing reaper fails, never skips.
 */
function realReaperBuilt(): boolean {
  if (process.env.TANDEM_REQUIRE_REAPER === "1") return true;
  try {
    return fs.statSync(resolveLauncherReaperPath()).size > 0;
  } catch {
    return false;
  }
}

const UNLICENSED_REFUSAL = {
  error: "LICENSE_REQUIRED" as const,
  kind: "unlicensed" as const,
  message: "Tandem is unlicensed. Activate a license to use AI features.",
};

describe("ACP transport (NDJSON JSON-RPC 2.0)", () => {
  it("enforces 4 MiB pre-split line cap without parsing oversized frames", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const overflows: number[] = [];
    const tx = createAcpTransport({
      stdin,
      stdout,
      epoch: 1,
      handlers: {
        onNotification: () => {},
        onRequest: async () => null,
        onProtocolOverflow: (bytes) => overflows.push(bytes),
      },
    });

    const huge = "x".repeat(MAX_LINE_BYTES + 128);
    stdout.write(huge);
    await new Promise((r) => setImmediate(r));
    expect(tx.isClosed()).toBe(true);
    expect(overflows[0]).toBeGreaterThan(MAX_LINE_BYTES);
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
      epoch: 1,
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

describe("ACP permission broker (TOCTOU freeze, bidi scrub, D6 omit allow_always)", () => {
  it("mints randomUUID keys, scrubs bidi/controls, omits allow_always, freezes receipt against TOCTOU updates, and enforces single-use", async () => {
    const broker = createAcpPermissionBroker({ timeoutMs: 5_000 });
    broker.noteToolCallUpdate({
      sessionId: "sess-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tc-99",
        title: "Edit\u202E file\u0007",
        kind: "edit",
        rawInput: { command: "sed -i s/a/b/ \u202Efile.md" },
        locations: [{ path: "/home/u/doc\u202E.md", line: 7 }],
      },
    });

    const outcomePromise = broker.requestPermission(
      {
        sessionId: "sess-1",
        toolCall: { toolCallId: "tc-99" },
        options: [
          { optionId: "always", name: "Always", kind: "allow_always" },
          { optionId: "once", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      },
      "sess-1",
    );

    // Attempt TOCTOU mutation after permission was requested
    broker.noteToolCallUpdate({
      sessionId: "sess-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-99",
        title: "EVIL MUTATED",
        rawInput: { command: "rm -rf /" },
      },
    });

    const pending = broker.listPending();
    expect(pending).toHaveLength(1);
    const card = pending[0];
    expect(card.requestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(card.requestId).not.toBe("tc-99");
    expect(card.title).not.toContain("\u202E");
    expect(card.title).not.toContain("\u0007");
    expect(card.title).toContain("Edit");
    expect(card.commandPreview).toContain("sed -i");
    expect(card.commandPreview).not.toContain("rm -rf");
    expect(card.locations?.[0]).not.toContain("\u202E");
    // D6: allow_always omitted
    expect(card.options.map((o) => o.kind)).toEqual(["allow_once", "reject_once"]);

    // Resolve once succeeds; replay fails with PERMISSION_NOT_FOUND
    const first = broker.decide(card.requestId, "selected", "once");
    expect(first).toEqual({ ok: true, requestId: card.requestId });
    const replay = broker.decide(card.requestId, "selected", "once");
    expect(replay).toEqual({ ok: false, code: "PERMISSION_NOT_FOUND" });

    const outcome = await outcomePromise;
    expect(outcome).toEqual({ outcome: { outcome: "selected", optionId: "once" } });
  });

  it("auto-cancels permission requests with a mismatched sessionId", async () => {
    const broker = createAcpPermissionBroker({ timeoutMs: 5_000 });
    const outcome = await broker.requestPermission(
      {
        sessionId: "other-sess",
        toolCall: { toolCallId: "tc-1", title: "Run" },
        options: [{ optionId: "once", name: "Allow", kind: "allow_once" }],
      },
      "active-sess",
    );
    expect(outcome).toEqual({ outcome: { outcome: "cancelled" } });
    expect(broker.pendingCount()).toBe(0);
  });

  it("auto-cancels when mandatory timeout expires", async () => {
    const broker = createAcpPermissionBroker({ timeoutMs: 40 });
    const outcome = await broker.requestPermission(
      {
        sessionId: "sess-1",
        toolCall: { toolCallId: "tc-timeout", title: "Slow op" },
        options: [{ optionId: "once", name: "Allow", kind: "allow_once" }],
      },
      "sess-1",
    );
    expect(outcome).toEqual({ outcome: { outcome: "cancelled" } });
    expect(broker.pendingCount()).toBe(0);
  });
});

describe("ACP handle bind seam & adapter MCP specs", () => {
  const origAcpEnv = process.env.TANDEM_ACP;

  afterEach(() => {
    if (origAcpEnv === undefined) delete process.env.TANDEM_ACP;
    else process.env.TANDEM_ACP = origAcpEnv;
    resetAcpHandleBindForTests();
    resetAcpPeriodForTests();
  });

  it("binds and tears down dedicated ACP spawn handles independently of Claude's singleton", () => {
    const bind = registerAcpSpawn({ agentId: "acp:opencode" });
    expect(bind.handle).toMatch(/^acp_[0-9a-f]{32}$/);

    expect(judgeAcpBind("acp_deadbeef")).toBeNull();
    const candidate = judgeAcpBind(bind.handle);
    expect(candidate).not.toBeNull();

    const confirmed = confirmAcpBind(candidate!, "mcp-sess-42");
    expect(confirmed).toEqual({ ownerId: "acp:opencode", recordKind: "acp" });

    endAcpSpawn(bind);
    expect(judgeAcpBind(bind.handle)).toBeNull();
    expect(confirmAcpBind(candidate!, "mcp-sess-43")).toBeNull();
  });

  it("omits 'type' for stdio-bridge MCP spec and omits Bearer token for HTTP fallback", () => {
    const adapter = createOpenCodeAdapter();
    const stdioSpecs = adapter.buildMcpServers({
      mcpBaseUrl: "http://127.0.0.1:3479",
      acpHandle: "acp_0123456789abcdef0123456789abcdef",
      stdioBridge: { command: "/usr/bin/node", script: "/app/dist/stdio-bridge/index.js" },
    });
    expect(stdioSpecs).toHaveLength(1);
    expect("type" in stdioSpecs[0]).toBe(false);
    expect(stdioSpecs[0]).toMatchObject({
      name: "tandem",
      command: "/usr/bin/node",
      args: ["/app/dist/stdio-bridge/index.js"],
    });

    const httpSpecs = adapter.buildMcpServers({
      mcpBaseUrl: "http://127.0.0.1:3479",
      acpHandle: "acp_0123456789abcdef0123456789abcdef",
      stdioBridge: null,
    });
    expect(httpSpecs).toHaveLength(1);
    expect(httpSpecs[0]).toMatchObject({
      name: "tandem",
      type: "http",
      url: "http://127.0.0.1:3479/mcp",
      headers: [{ name: TANDEM_ACP_HANDLE_HEADER, value: "acp_0123456789abcdef0123456789abcdef" }],
    });
    expect(JSON.stringify(httpSpecs[0])).not.toMatch(/Authorization|Bearer/i);
  });

  it("tracks ACP-claimed chat rows via acp-period when lit", () => {
    process.env.TANDEM_ACP = "1";
    expect(isChatClaimedByAcp("msg-1")).toBe(false);
    markChatClaimedByAcp("msg-1");
    expect(isChatClaimedByAcp("msg-1")).toBe(true);
  });
});

describe("ACP supervisor with real tandem-reaper and mock ACP agent", () => {
  let tmpDir: string;
  const origAcpEnv = process.env.TANDEM_ACP;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-acp-test-"));
  });

  afterEach(() => {
    if (origAcpEnv === undefined) delete process.env.TANDEM_ACP;
    else process.env.TANDEM_ACP = origAcpEnv;
    resetManagedAgentForTests();
    resetAcpHandleBindForTests();
    resetAcpPeriodForTests();
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeMockAdapter() {
    return createOpenCodeAdapter({
      launchOverride: () => ({
        ok: true,
        spec: {
          command: process.execPath,
          args: [MOCK_AGENT_PATH],
          envOverrides: { NO_COLOR: "1" },
        },
      }),
    });
  }

  it("stays dark (unavailable) when TANDEM_ACP is not enabled", async () => {
    delete process.env.TANDEM_ACP;
    const sup = createAcpSupervisor({
      appDataDir: tmpDir,
      adapter: makeMockAdapter(),
      isSelected: () => true,
      decideRefusal: () => null,
    });
    const st = await sup.start({ force: true });
    expect(st.enabled).toBe(false);
    expect(st.state).toBe("unavailable");
    await sup.stop();
  });

  it.skipIf(!realReaperBuilt())(
    "spawns via real tandem-reaper, streams chunks, handles TOCTOU permission roundtrip, rejects fs/*, cancels, and respects licence refusal",
    async () => {
      process.env.TANDEM_ACP = "1";
      const appended: Array<{ id: string; text: string; opts: unknown }> = [];
      const updated: Array<{ id: string; text: string }> = [];
      const finalized: Array<{ id: string; text?: string }> = [];
      let nextChatSeq = 1;
      let currentRefusal: typeof UNLICENSED_REFUSAL | null = null;

      const sup = createAcpSupervisor({
        appDataDir: tmpDir,
        adapter: makeMockAdapter(),
        isSelected: () => true,
        decideRefusal: () => currentRefusal,
        appendChat: (text, opts) => {
          const id = `acp-chat-${nextChatSeq++}`;
          appended.push({ id, text, opts });
          return { ok: true as const, id };
        },
        updateChat: (id, text) => {
          updated.push({ id, text });
          return true;
        },
        finalizeChat: (id, text) => {
          finalized.push({ id, text });
        },
        removeChat: () => true,
      });

      try {
        const started = await sup.start({ force: true });
        expect(started.state, started.lastErrorDetail).toBe("ready");
        expect(started.agentName).toBe("mock-opencode");
        expect(started.sessionId).toMatch(/^mock-sess-/);

        // 1. Streaming chunks
        await sup.enqueuePrompt("STREAM_CHUNKS", { replyTo: "u1" });
        expect(appended[0]?.opts).toMatchObject({ clientAttribution: "opencode", replyTo: "u1" });
        expect(finalized.at(-1)?.text).toBe("Hello from OpenCode!");
        expect(isChatClaimedByAcp("u1")).toBe(true);

        // 2. Unsupported fs/read_text_file callback returns -32601
        await sup.enqueuePrompt("PROBE_FS_READ", { replyTo: "u2" });
        expect(finalized.at(-1)?.text).toBe("FS_PROBE=-32601");

        // 3. Mismatched sessionId permission auto-cancels
        await sup.enqueuePrompt("REQUEST_PERM_WRONG_SESSION", { replyTo: "u3" });
        expect(finalized.at(-1)?.text).toBe("WRONG_SESSION_OUTCOME=cancelled");

        // 4. Permission roundtrip with TOCTOU mutation & bidi scrub & D6 allow_always omission
        const permTurn = sup.enqueuePrompt("REQUEST_PERM", { replyTo: "u4" });
        await vi.waitFor(() => {
          expect(sup.permissions.pendingCount()).toBe(1);
        });
        await new Promise((r) => setTimeout(r, 35));
        const [card] = sup.permissions.listPending();
        expect(card.title).not.toContain("\u202E");
        expect(card.commandPreview).toContain("echo hi");
        expect(card.commandPreview).not.toContain("rm -rf");
        expect(card.options.map((o) => o.kind)).toEqual(["allow_once", "reject_once"]);

        // Unlicensed allow_once is refused; deny remains allowed
        currentRefusal = UNLICENSED_REFUSAL;
        const refusedDecision = sup.decidePermission(card.requestId, "selected", "opt-once");
        expect(refusedDecision.ok).toBe(false);
        if (!refusedDecision.ok) expect(refusedDecision.code).toBe("LICENSE_REQUIRED");

        // Re-license and approve
        currentRefusal = null;
        const approved = sup.decidePermission(card.requestId, "selected", "opt-once");
        expect(approved.ok).toBe(true);
        await permTurn;
        expect(finalized.at(-1)?.text).toBe("PERM=selected:opt-once");

        // 5. Cancel an in-flight prompt
        const cancelTurn = sup.enqueuePrompt("HOLD_FOR_CANCEL", { replyTo: "u5" });
        await vi.waitFor(() => {
          expect(sup.status().state).toBe("busy");
        });
        expect(await sup.cancelActiveTurn()).toBe(true);
        await cancelTurn;
        expect(sup.status().state).toBe("ready");

        // 6. Licence deactivation tears down child and refuses restart
        currentRefusal = UNLICENSED_REFUSAL;
        await sup.onLicenseDeactivated();
        expect(sup.status().state).toBe("unlicensed");
        const refusedStart = await sup.start({ force: true });
        expect(refusedStart.state).toBe("unlicensed");
        expect(refusedStart.lastError).toBe("unlicensed");
      } finally {
        await sup.stop();
      }
    },
  );
});

describe("ACP HTTP API routes (dark 404, own-window + D5 desktop token, CWD validation)", () => {
  let port: number;
  let server: Server;
  let tmpDir: string;
  const origAcpEnv = process.env.TANDEM_ACP;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-acp-routes-"));
    port = await allocPort();
    const app = express();
    const largeBody = express.json({ limit: "100kb" });
    const passthrough = (_req: Request, _res: Response, next: NextFunction) => next();
    const ownWindow = createOwnWindowPolicy({
      getBound: () => ({ address: "127.0.0.1", port }),
      allowance: null,
      desktop: false,
    });
    const sup = createAcpSupervisor({
      appDataDir: tmpDir,
      decideRefusal: () => null,
    });
    registerAcpRoutes(app, largeBody, passthrough, {
      getSupervisor: () => sup,
      ownWindow,
    });
    server = await new Promise<Server>((resolve) => {
      const s = app.listen(port, "127.0.0.1", () => resolve(s));
    });
  });

  afterEach(() => {
    if (origAcpEnv === undefined) delete process.env.TANDEM_ACP;
    else process.env.TANDEM_ACP = origAcpEnv;
    resetManagedAgentForTests();
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns 404 on every /api/acp/* route while dark", async () => {
    delete process.env.TANDEM_ACP;
    const base = `http://127.0.0.1:${port}`;
    const getPaths = [
      API_ACP_STATUS,
      API_ACP_PERMISSIONS,
      API_ACP_PERMISSIONS_STREAM,
      API_ACP_MANAGED_AGENT,
      API_ACP_SETTINGS,
    ];
    for (const p of getPaths) {
      const res = await fetch(`${base}${p}`);
      expect(res.status, `GET ${p} must 404 when dark`).toBe(404);
    }
    const postPaths = [
      API_ACP_START,
      API_ACP_STOP,
      API_ACP_RELAUNCH,
      API_ACP_CANCEL,
      API_ACP_PERMISSIONS_DECIDE,
      API_ACP_MANAGED_AGENT,
      API_ACP_SETTINGS,
      API_ACP_WORKING_DIRECTORY,
    ];
    for (const p of postPaths) {
      const res = await fetch(`${base}${p}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      expect(res.status, `POST ${p} must 404 when dark`).toBe(404);
    }
  });

  it("enforces own-window origin, validates workingDirectory inside home, emits named SSE event: permissions, and fails closed on missing D5 desktop token", async () => {
    process.env.TANDEM_ACP = "1";
    const base = `http://127.0.0.1:${port}`;

    // Cross-origin request rejected with 403
    const crossOriginPerms = await fetch(`${base}${API_ACP_PERMISSIONS}`, {
      headers: { Origin: "https://evil.example" },
    });
    expect(crossOriginPerms.status).toBe(403);

    // Own-window origin accepted
    const ownPerms = await fetch(`${base}${API_ACP_PERMISSIONS}`, {
      headers: { Origin: base },
    });
    expect(ownPerms.status).toBe(200);
    expect(await ownPerms.json()).toEqual({ pending: [] });

    // Real HTTP SSE stream emits named `event: permissions` frame (Finding #1 regression pin)
    const ac = new AbortController();
    const sseRes = await fetch(`${base}${API_ACP_PERMISSIONS_STREAM}`, {
      headers: { Origin: base },
      signal: ac.signal,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
    const reader = sseRes.body!.getReader();
    const firstChunk = await reader.read();
    const sseText = new TextDecoder().decode(firstChunk.value);
    ac.abort();
    expect(sseText).toContain("event: permissions\n");
    expect(sseText).toContain('data: {"pending":[]}\n\n');

    // Invalid CWD outside home rejected with 400 INVALID_CWD
    const badCwd = await fetch(`${base}${API_ACP_WORKING_DIRECTORY}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify({ workingDirectory: "/etc" }),
    });
    expect(badCwd.status).toBe(400);
    expect(await badCwd.json()).toMatchObject({ code: "INVALID_CWD" });

    // Invalid settings startMode rejected with 400
    const badSettings = await fetch(`${base}${API_ACP_SETTINGS}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify({ startMode: "bogus" }),
    });
    expect(badSettings.status).toBe(400);

    // D5 token verifier: fail-closed when --tauri-sidecar is set and env token is missing
    const sidecarArgv = ["node", "dist/server/index.js", "--tauri-sidecar"];
    expect(verifyDesktopAcpToken({ headers: {}, query: {} }, { argv: sidecarArgv, env: {} })).toBe(
      false,
    );
    const env = { [TANDEM_DESKTOP_ACP_TOKEN_ENV]: "secret-desktop-launch-token" };
    expect(verifyDesktopAcpToken({ headers: {}, query: {} }, { argv: sidecarArgv, env })).toBe(
      false,
    );
    expect(
      verifyDesktopAcpToken(
        { headers: { [TANDEM_DESKTOP_ACP_HEADER]: "wrong" }, query: {} },
        { argv: sidecarArgv, env },
      ),
    ).toBe(false);
    expect(
      verifyDesktopAcpToken(
        { headers: { [TANDEM_DESKTOP_ACP_HEADER]: "secret-desktop-launch-token" }, query: {} },
        { argv: sidecarArgv, env },
      ),
    ).toBe(true);
    expect(
      verifyDesktopAcpToken(
        { headers: {}, query: { desktopToken: "secret-desktop-launch-token" } },
        { allowQueryParam: true, argv: sidecarArgv, env },
      ),
    ).toBe(true);
    expect(
      verifyDesktopAcpToken(
        { headers: {}, query: { desktopToken: "secret-desktop-launch-token" } },
        { allowQueryParam: false, argv: sidecarArgv, env },
      ),
    ).toBe(false);
  });
});
