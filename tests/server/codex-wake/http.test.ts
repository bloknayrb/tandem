import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CODEX_WAKE_MESSAGE,
  codexWakeAllowance,
  FIRST_WAKE_NOTICE,
  lookForCodexWork,
} from "../../../src/server/codex-wake/index.js";
import { GATHER_MS, QUIET_MS } from "../../../src/server/codex-wake/waker.js";
import { addDoc, removeDoc } from "../../../src/server/documents/registry-testing.js";
import {
  attachObservers,
  getSubscriberCount,
  resetForTesting as resetQueue,
} from "../../../src/server/events/queue.js";
import { ownershipChatSide } from "../../../src/server/inbox/chat-settle.js";
import { resetInbox } from "../../../src/server/inbox/state.js";
import { documentWaiting } from "../../../src/server/inbox/waiting.js";
import * as refusal from "../../../src/server/license/ai-refusal.js";
import { populateYDoc } from "../../../src/server/mcp/document.js";
import { getOpenDocs } from "../../../src/server/mcp/document-service.js";
import { closeMcpSession, startMcpServerHttp } from "../../../src/server/mcp/server.js";
import * as localPeriod from "../../../src/server/models/local-period.js";
import {
  getBuffer as notices,
  resetForTesting as resetNotices,
  subscribe as subscribeToNotices,
} from "../../../src/server/notifications.js";
import {
  setOpenDocumentIdsSource,
  setOwnershipChatSide,
  setWaitingProbe,
} from "../../../src/server/ownership/seams.js";
import { resetOwnershipForTests } from "../../../src/server/ownership/test-seams.js";
import { getOrCreateDocument } from "../../../src/server/yjs/provider.js";
import { API_CODEX_WAKE } from "../../../src/shared/codex/contract.js";
import { Y_MAP_ANNOTATIONS } from "../../../src/shared/constants.js";
import { withBrowser } from "../../../src/shared/origins.js";
import { allocPort } from "../../helpers/alloc-port.js";
import { setCtrlMode } from "../../helpers/ctrl-mode.js";

/**
 * The whole path over real HTTP: a session that behaves as Codex does, a
 * comment made in the browser, and a stand-in `codex` on PATH that records
 * what it was run with. Plus the setting's route.
 */
const THREAD = "019b46a1-7c55-7d40-9f0e-3a4b5c6d7e8f";
const DOC = "codex-wake-http-doc";

let root: string;
let ranFile: string;
let baseUrl: string;
let server: Server;
let streams: AbortController;
const openStreams: Response[] = [];

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  root = mkdtempSync(path.join(tmpdir(), "tandem-codex-wake-http-"));
  ranFile = path.join(root, "ran");
  mkdirSync(path.join(root, "bin"));
  mkdirSync(path.join(root, "data"));
  writeFileSync(
    path.join(root, "bin", "codex"),
    `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done >> '${ranFile}'\npwd > '${ranFile}.cwd'\n`,
    { mode: 0o755 },
  );
  vi.stubEnv("TANDEM_APP_DATA_DIR", path.join(root, "data"));
  vi.stubEnv("TANDEM_OWNERSHIP", "1");
  vi.stubEnv("PATH", `${path.join(root, "bin")}${path.delimiter}${process.env.PATH}`);
  resetQueue();
  resetInbox();
  resetNotices();
  resetOwnershipForTests();
  const port = await allocPort();
  baseUrl = `http://127.0.0.1:${port}`;
  server = await startMcpServerHttp(port, "127.0.0.1");
  streams = new AbortController();
  // The lines of `src/server/index.ts`.
  setOwnershipChatSide(ownershipChatSide);
  setWaitingProbe(documentWaiting);
  setOpenDocumentIdsSource(() => getOpenDocs().keys());
  setCtrlMode("tandem");
  const ydoc = getOrCreateDocument(DOC);
  populateYDoc(ydoc, "Hello world, this is a test document.");
  addDoc(DOC, {
    id: DOC,
    filePath: path.join(root, "d.md"),
    format: "md",
    readOnly: false,
    source: "file",
  });
  attachObservers(DOC, ydoc);
});

afterEach(async () => {
  streams.abort();
  openStreams.length = 0;
  await closeMcpSession();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  removeDoc(DOC);
  const annotations = getOrCreateDocument(DOC).getMap(Y_MAP_ANNOTATIONS);
  for (const key of [...annotations.keys()]) annotations.delete(key);
  setCtrlMode(null);
  resetQueue();
  resetNotices();
  resetOwnershipForTests();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};

type Call = (name: string, args?: Record<string, unknown>) => Promise<string>;

/** Connect, open the stream and call one tool, as Codex does. Returns how to call another. */
async function connect(clientName: string, extra: Record<string, string> = {}): Promise<Call> {
  const init = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: { ...HEADERS, ...extra },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: clientName, version: "0.179.0" },
      },
    }),
  });
  await init.text();
  const headers = { ...HEADERS, "mcp-session-id": init.headers.get("mcp-session-id") ?? "" };
  const post = (body: unknown) =>
    fetch(`${baseUrl}/mcp`, { method: "POST", headers, body: JSON.stringify(body) }).then((r) =>
      r.text(),
    );
  await post({ jsonrpc: "2.0", method: "notifications/initialized" });
  // Held, or the garbage collector ends the stream and with it the session's place.
  openStreams.push(await fetch(`${baseUrl}/mcp`, { headers, signal: streams.signal }));
  const call: Call = (name, args = {}) =>
    post({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name, arguments: args, _meta: { threadId: THREAD, sessionId: THREAD } },
    });
  await call("tandem_status");
  return call;
}

function comment(id = "c1"): void {
  const ydoc = getOrCreateDocument(DOC);
  withBrowser(ydoc, () =>
    ydoc.getMap(Y_MAP_ANNOTATIONS).set(id, {
      id,
      author: "user",
      type: "comment",
      audience: "outbound",
      range: { from: 0, to: 5 },
      content: "SECRET-TEXT",
      status: "pending",
      timestamp: Date.now(),
      rev: 1,
    }),
  );
}

const own = () => ({ Origin: baseUrl, "Content-Type": "application/json" });
const setting = async (init: RequestInit = {}) => {
  const res = await fetch(`${baseUrl}${API_CODEX_WAKE}`, { headers: own(), ...init });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};
const turn = (enabled: unknown) => setting({ method: "POST", body: JSON.stringify({ enabled }) });

describe.skipIf(process.platform === "win32")("a comment wakes the Codex that is connected", () => {
  it("runs `codex queue` once with the thread and a fixed message, and says so once", async () => {
    subscribeToNotices(() => {}, { ownWindow: true });
    const call = await connect("codex-mcp-client");
    expect((await setting()).body).toEqual({ enabled: true, sessions: 1 });

    comment();
    await vi.waitFor(() => expect(existsSync(`${ranFile}.cwd`)).toBe(true), 15_000);
    expect(readFileSync(ranFile, "utf-8")).toBe(
      ["queue", "--thread", THREAD, "--message", CODEX_WAKE_MESSAGE, ""].join("\n"),
    );
    // Not the folder Tandem was started in.
    expect(readFileSync(`${ranFile}.cwd`, "utf-8").trim()).not.toBe(process.cwd());
    await vi.waitFor(() => expect(notices().map((n) => n.message)).toEqual([FIRST_WAKE_NOTICE]));
    const logged = vi.mocked(console.error).mock.calls.flat().join("\n");
    expect(logged).not.toContain(THREAD);
    expect(logged).not.toContain("SECRET-TEXT");

    // The poll it was woken for, and the answer. Nothing has said the poll
    // arrived, so the comment still counts as waiting; it is no reason to wake.
    expect(await call("tandem_checkInbox", { cursor: "start" })).toContain("SECRET-TEXT");
    lookForCodexWork();
    await new Promise((resolve) => setTimeout(resolve, QUIET_MS + GATHER_MS));
    expect(
      readFileSync(ranFile, "utf-8")
        .split("\n")
        .filter((l) => l === "queue"),
    ).toHaveLength(1);
  }, 30_000);
});

it.skipIf(process.platform === "win32")(
  "a comment written before any Codex was connected wakes the one that connects",
  async () => {
    comment("c2");
    await new Promise((resolve) => setTimeout(resolve, GATHER_MS));
    await connect("codex-mcp-client");
    await vi.waitFor(() => expect(existsSync(ranFile)).toBe(true), 15_000);
  },
  30_000,
);

describe("who is not woken, and who does not count as listening", () => {
  it.each([
    ["another client", "claude-code", {}],
    ["a Codex that carries a Tandem handle", "codex-mcp-client", { "X-Tandem-Owner-Handle": "x" }],
  ])("%s", async (_name, clientName, headers) => {
    await connect(clientName, headers as Record<string, string>);
    expect(getSubscriberCount()).toBe(0);
    expect((await setting()).body.sessions).toBe(0);
  });

  it("a Codex that can be woken, either: Claude sessions must still be told nothing reaches them", async () => {
    await connect("codex-mcp-client");
    expect((await setting()).body.sessions).toBe(1);
    expect(getSubscriberCount()).toBe(0);
  });
});

it("a poll is still answered when the wake bookkeeping throws", async () => {
  const call = await connect("codex-mcp-client");
  vi.spyOn(localPeriod, "inLocalPeriod").mockImplementationOnce(() => {
    throw new Error("broken");
  });
  expect(await call("tandem_checkInbox", { cursor: "start" })).toContain("summary");
  expect(vi.mocked(console.error).mock.calls.flat().join("\n")).toContain(
    "Could not note a Codex request",
  );
});

describe("what may reach an AI, asked right before each wake", () => {
  it("everything in Tandem mode, chat in Solo or while the mode is unknown", () => {
    expect(codexWakeAllowance()).toBe("all");
    setCtrlMode("solo");
    expect(codexWakeAllowance()).toBe("chat-only");
    setCtrlMode(null);
    expect(codexWakeAllowance()).toBe("chat-only");
  });

  it("nothing while the setting is off", async () => {
    await turn(false);
    expect(codexWakeAllowance()).toBe("none");
  });

  it("nothing while unlicensed", () => {
    vi.spyOn(refusal, "aiRefusal").mockReturnValue({} as never);
    expect(codexWakeAllowance()).toBe("none");
  });

  it("nothing while a local model answers", () => {
    vi.spyOn(localPeriod, "inLocalPeriod").mockReturnValue(true);
    expect(codexWakeAllowance()).toBe("none");
  });
});

describe(`GET and POST ${API_CODEX_WAKE}`, () => {
  it("switches off and on, and remembers", async () => {
    expect(await turn(false)).toEqual({
      status: 200,
      body: { enabled: false, sessions: 0, persisted: true },
    });
    const file = path.join(root, "data", "codex-wake.json");
    expect(JSON.parse(readFileSync(file, "utf-8")).enabled).toBe(false);
    expect((await turn(true)).body.enabled).toBe(true);
  });

  it("says when a change was not saved, and never claims to be on", async () => {
    mkdirSync(path.join(root, "data", "codex-wake.json", "x"), { recursive: true });
    expect(await turn(true)).toEqual({
      status: 500,
      body: { enabled: false, sessions: 0, persisted: false },
    });
  });

  it.each([[undefined], ["true"], [1], [null]])("refuses enabled: %j", async (enabled) => {
    expect((await turn(enabled)).status).toBe(400);
    expect((await setting()).body.enabled).toBe(true);
  });

  it.each([
    ["another port on this computer", { Origin: "http://127.0.0.1:5999" }],
    ["localhost, which other pages can be served from", { Origin: "http://localhost:3000" }],
    [
      "the desktop window, on a server that is not the desktop's",
      { Origin: "http://tauri.localhost" },
    ],
    ["no Origin", {}],
  ])("answers nobody but Tandem's own window: %s", async (_name, origin) => {
    const headers = { "Content-Type": "application/json", ...origin } as Record<string, string>;
    expect((await setting({ headers })).status).toBe(403);
    const post = await setting({ method: "POST", headers, body: '{"enabled":false}' });
    expect(post.status).toBe(403);
    expect((await setting()).body.enabled).toBe(true);
  });
});
