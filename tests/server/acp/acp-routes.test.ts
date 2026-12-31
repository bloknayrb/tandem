import type { Server } from "node:http";
import express, { type NextFunction, type Request, type Response } from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registerAcpRoutes } from "../../../src/server/acp/api-routes.js";
import { verifyDesktopAcpToken } from "../../../src/server/acp/desktop-token.js";
import { resetManagedAgentForTests } from "../../../src/server/acp/managed-agent.js";
import {
  type AcpPermissionBroker,
  createAcpPermissionBroker,
} from "../../../src/server/acp/permissions.js";
import type { AcpStartResult, AcpSupervisor } from "../../../src/server/acp/supervisor.js";
import type { Handler } from "../../../src/server/mcp/routes/_shared.js";
import { createOwnWindowPolicy } from "../../../src/server/models/own-window.js";
import {
  registerAcpSpawn,
  resetAcpHandleBindForTests,
} from "../../../src/server/sessions/acp-handle-bind.js";
import * as contract from "../../../src/shared/acp/contract.js";
import { allocPort } from "../../helpers/alloc-port.js";

const refusal = vi.hoisted(() => ({ now: null as object | null }));
vi.mock("../../../src/server/license/ai-refusal.js", async (load) => ({
  ...(await load<object>()),
  aiRefusal: () => refusal.now,
}));

const {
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
  TANDEM_DESKTOP_ACP_HEADER,
  TANDEM_DESKTOP_ACP_TOKEN_ENV,
} = contract;

const READS = [
  API_ACP_PERMISSIONS,
  API_ACP_PERMISSIONS_STREAM,
  API_ACP_MANAGED_AGENT,
  API_ACP_SETTINGS,
];
const WRITES = [
  API_ACP_START,
  API_ACP_STOP,
  API_ACP_RELAUNCH,
  API_ACP_CANCEL,
  API_ACP_PERMISSIONS_DECIDE,
  API_ACP_MANAGED_AGENT,
  API_ACP_SETTINGS,
];

let base: string;
let server: Server;
let broker: AcpPermissionBroker;
let settings: contract.AcpSettings;
let startResult: AcpStartResult;
let ready = true;
const startModeChanged = vi.fn(async () => {});
const switchAgent = vi.fn();
const status: contract.AcpStatusResponse = {
  enabled: true,
  managedAgent: "opencode",
  agentKind: "opencode",
  state: "error",
  startMode: "auto",
  pendingPermissionCount: 0,
  lastError: "crashed",
  lastErrorDetail: "/home/u/private",
};

beforeAll(async () => {
  const port = await allocPort();
  base = `http://127.0.0.1:${port}`;
  const app = express();
  const supervisor = {
    status: () => status,
    start: async () => startResult,
    relaunch: async () => startResult,
    stop: async () => true,
    cancel: () => true,
    startModeChanged,
    get permissions() {
      return broker;
    },
  } as unknown as AcpSupervisor;
  registerAcpRoutes(app, (_req: Request, _res: Response, next: NextFunction) => next(), {
    getSupervisor: () => (ready ? supervisor : null),
    settings: () => ({
      read: () => settings,
      update: async (patch) => {
        settings = { ...settings, ...patch };
        return settings;
      },
    }),
    ownWindow: createOwnWindowPolicy({
      getBound: () => ({ address: "127.0.0.1", port }),
      allowance: null,
      desktop: false,
    }),
    switchAgent,
  });
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(port, "127.0.0.1", () => resolve(s));
  });
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

beforeEach(() => {
  vi.stubEnv("TANDEM_ACP", "1");
  settings = { startMode: "auto", idleTimeoutMs: 60_000 };
  startResult = { ok: true };
  refusal.now = null;
  broker = createAcpPermissionBroker();
});

afterEach(() => {
  broker.cancelAll();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  resetManagedAgentForTests();
  resetAcpHandleBindForTests();
});

const get = (path: string, origin = base) => fetch(base + path, { headers: { Origin: origin } });
const post = (path: string, body: object = {}, origin = base) =>
  fetch(base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify(body),
  });

describe("/api/acp/*", () => {
  it("answers 404 everywhere while dark", async () => {
    vi.stubEnv("TANDEM_ACP", "");
    for (const p of [API_ACP_STATUS, ...READS]) expect((await get(p)).status, p).toBe(404);
    for (const p of WRITES) expect((await post(p)).status, p).toBe(404);
  });

  it("is for Tandem's own window only, apart from a status without its detail", async () => {
    const other = "https://evil.example";
    for (const p of READS) expect((await get(p, other)).status, p).toBe(403);
    for (const p of WRITES) expect((await post(p, {}, other)).status, p).toBe(403);
    // In the assistant's words: the rule is the model settings', the subject is not.
    const { message } = (await (await post(API_ACP_START, {}, other)).json()) as Record<
      string,
      string
    >;
    expect(message).toBe(
      "The assistant Tandem runs can only be controlled in Tandem's own window.",
    );
    const seen = (await (await get(API_ACP_STATUS, other)).json()) as object;
    expect(seen).toMatchObject({ lastError: "crashed" });
    expect(seen).not.toHaveProperty("lastErrorDetail");
    expect(await (await get(API_ACP_STATUS)).json()).toEqual(status);
  });

  it("knows every route the contract names", () => {
    const named = Object.entries(contract).filter(([name]) => name.startsWith("API_ACP_"));
    expect(named.map(([, p]) => p).sort()).toEqual(
      [...new Set([API_ACP_STATUS, ...READS, ...WRITES])].sort(),
    );
  });

  it("says why it did not start", async () => {
    expect((await post(API_ACP_START)).status).toBe(200);
    startResult = { ok: false, reason: "closed", gate: "not-selected" };
    const refused = await post(API_ACP_START);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: "ACP_NOT_SELECTED" });
    startResult = { ok: false, reason: "closed", gate: "walkthrough" };
    expect(await (await post(API_ACP_START)).json()).toMatchObject({
      message: "OpenCode can start once you finish setting up Tandem.",
    });
    startResult = {
      ok: false,
      reason: "refused",
      refusal: { error: "LICENSE_REQUIRED", kind: "unlicensed", message: "No licence." },
    };
    expect(await (await post(API_ACP_RELAUNCH)).json()).toMatchObject({
      error: "LICENSE_REQUIRED",
    });
  });

  it("reports a switch that could not happen", async () => {
    switchAgent.mockResolvedValueOnce({ ok: false, stillRunning: "claude" });
    const res = await post(API_ACP_MANAGED_AGENT, { agent: "opencode" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "ACP_STOP_FAILED" });
    expect((await post(API_ACP_MANAGED_AGENT, { agent: "gemini" })).status).toBe(400);
    expect(switchAgent).toHaveBeenCalledTimes(1);
  });

  it("offers Codex only in a build that can run it", async () => {
    vi.stubEnv("TANDEM_CODEX_AGENT", "");
    expect((await post(API_ACP_MANAGED_AGENT, { agent: "codex" })).status).toBe(400);
    expect(switchAgent).not.toHaveBeenCalled();
    vi.stubEnv("TANDEM_CODEX_AGENT", "1");
    switchAgent.mockResolvedValueOnce({ ok: true });
    expect((await post(API_ACP_MANAGED_AGENT, { agent: "codex" })).status).toBe(200);
    expect(switchAgent).toHaveBeenCalledWith("codex");
  });

  it("applies a start mode only when it changed, and refuses a bad one", async () => {
    expect((await post(API_ACP_SETTINGS, { startMode: "bogus" })).status).toBe(400);
    expect((await post(API_ACP_SETTINGS, { idleTimeoutMs: -1 })).status).toBe(400);
    await post(API_ACP_SETTINGS, { startMode: "auto" });
    expect(startModeChanged).not.toHaveBeenCalled();
    await post(API_ACP_SETTINGS, { startMode: "off" });
    expect(startModeChanged).toHaveBeenCalledTimes(1);
  });

  describe("a decision", () => {
    const raise = (): Promise<unknown> => {
      const { serial } = registerAcpSpawn();
      return broker.request(
        {
          sessionId: "s",
          toolCall: { toolCallId: "c", title: "tandem_open", rawInput: { filePath: "/a.md" } },
          options: [
            { optionId: "once", name: "Once", kind: "allow_once" },
            { optionId: "no", name: "No", kind: "reject_once" },
          ],
        },
        { asked: { tool: "tandem_open", args: { filePath: "/a.md" } }, known: undefined },
        { serial, sessionId: "s" },
      );
    };

    it("allows with the digest, and not without it", async () => {
      const answer = raise();
      const [card] = broker.list().pending;
      const pick = { requestId: card.requestId, outcome: "selected", optionId: "once" };
      expect((await post(API_ACP_PERMISSIONS_DECIDE, pick)).status).toBe(400);
      const res = await post(API_ACP_PERMISSIONS_DECIDE, { ...pick, digest: card.digest });
      expect(res.status).toBe(200);
      expect(await answer).toEqual({ outcome: { outcome: "selected", optionId: "once" } });
      expect((await post(API_ACP_PERMISSIONS_DECIDE, pick)).status).toBe(404);
    });

    it("an option the card does not have is an error, not a refusal", async () => {
      const answer = raise();
      const { requestId, digest } = broker.list().pending[0];
      const pick = { requestId, outcome: "selected", digest };
      const unknown = await post(API_ACP_PERMISSIONS_DECIDE, { ...pick, optionId: "gone" });
      expect(unknown.status).toBe(400);
      expect(broker.count()).toBe(1);
      await post(API_ACP_PERMISSIONS_DECIDE, { ...pick, optionId: "no" });
      expect(await answer).toEqual({ outcome: { outcome: "selected", optionId: "no" } });
    });

    it("without a licence, Deny still works and Allow does not", async () => {
      refusal.now = { error: "LICENSE_REQUIRED", kind: "unlicensed", message: "No licence." };
      const answer = raise();
      const { requestId, digest } = broker.list().pending[0];
      const allow = { requestId, outcome: "selected", optionId: "once", digest };
      const refused = await post(API_ACP_PERMISSIONS_DECIDE, allow);
      expect(await refused.json()).toMatchObject({ error: "LICENSE_REQUIRED" });
      expect(broker.count()).toBe(1);
      await post(API_ACP_PERMISSIONS_DECIDE, { requestId, outcome: "cancelled" });
      expect(await answer).toEqual({ outcome: { outcome: "selected", optionId: "no" } });
    });

    it("refuses a malformed one", async () => {
      for (const body of [{}, { requestId: "x" }, { requestId: "x", outcome: "selected" }]) {
        expect((await post(API_ACP_PERMISSIONS_DECIDE, body)).status).toBe(400);
      }
    });

    it("ends a stream opened before the agent's supervisor exists, so it is opened again", async () => {
      ready = false;
      const res = await fetch(base + API_ACP_PERMISSIONS_STREAM, { headers: { Origin: base } });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      expect(await res.text()).toBe("");
      ready = true;
    });

    it("streams the cards as they come", async () => {
      const stop = new AbortController();
      const res = await fetch(base + API_ACP_PERMISSIONS_STREAM, {
        headers: { Origin: base },
        signal: stop.signal,
      });
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      const reader = res.body!.getReader();
      const next = async () => new TextDecoder().decode((await reader.read()).value);
      expect(await next()).toBe('event: permissions\ndata: {"pending":[],"waiting":0}\n\n');
      void raise();
      expect(await next()).toContain('"tool":"tandem_open"');
      stop.abort();
    });
  });
});

describe("the desktop app's launch token (ADR-060 D5)", () => {
  const argv = ["node", "dist/server/index.js", "--tauri-sidecar"];
  const token = "secret-desktop-launch-token";
  const env = { [TANDEM_DESKTOP_ACP_TOKEN_ENV]: token };
  const header = (value: string) => ({
    headers: { [TANDEM_DESKTOP_ACP_HEADER]: value },
    query: {},
  });

  it("is required on the desktop, also when none was set", () => {
    expect(verifyDesktopAcpToken({ headers: {}, query: {} }, { argv, env: {} })).toBe(false);
    expect(verifyDesktopAcpToken({ headers: {}, query: {} }, { argv, env })).toBe(false);
    expect(verifyDesktopAcpToken(header("wrong"), { argv, env })).toBe(false);
    expect(verifyDesktopAcpToken(header(token), { argv, env })).toBe(true);
    expect(verifyDesktopAcpToken({ headers: {}, query: {} }, { argv: [], env: {} })).toBe(true);
  });

  it("may be in the address for the stream only", () => {
    const req = { headers: {}, query: { desktopToken: token } };
    expect(verifyDesktopAcpToken(req, { allowQueryParam: true, argv, env })).toBe(true);
    expect(verifyDesktopAcpToken(req, { argv, env })).toBe(false);
  });
});

// The gate ahead of the parser asks for the token first; this is what is left
// if a registration ever loses it.
it("each write asks for the desktop token again in its handler", async () => {
  vi.stubEnv("TANDEM_DESKTOP_ACP_TOKEN", "a".repeat(64));
  const argv = process.argv;
  process.argv = [...argv, "--tauri-sidecar"];
  type Route = { path: string; methods: { post?: boolean }; stack: Array<{ handle: unknown }> };
  const registered = server.listeners("request")[0] as unknown as {
    router: { stack: Array<{ route?: Route }> };
  };
  const bare = express();
  for (const { route } of registered.router.stack) {
    if (!route?.methods.post) continue;
    bare.post(route.path, express.json(), route.stack.at(-1)?.handle as Handler);
  }
  const port = await allocPort();
  const listening = bare.listen(port, "127.0.0.1");
  try {
    for (const path of WRITES) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: "POST",
        headers: { Origin: base, "Content-Type": "application/json" },
        body: "{}",
      });
      expect(res.status, path).toBe(403);
      expect(await res.json(), path).toMatchObject({ code: "OWN_WINDOW_ONLY" });
    }
  } finally {
    process.argv = argv;
    vi.unstubAllEnvs();
    await new Promise<void>((resolve) => listening.close(() => resolve()));
  }
});
