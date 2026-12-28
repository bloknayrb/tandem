import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDocumentById, getOpenDocs } from "../../src/server/mcp/document-service.js";
import {
  closeMcpSession,
  mcpSessionBindsForTests,
  mcpSessionOwnerIdsForTests,
  reapIdleMcpSessions,
  startMcpServerHttp,
} from "../../src/server/mcp/server.js";
import { DEFAULT_MAX_SESSIONS } from "../../src/server/mcp/transport-registry.js";
import { setOwnSpawnSource } from "../../src/server/ownership/lifecycle.js";
import { getOwnerRecord, heldDocumentIds } from "../../src/server/ownership/records.js";
import { setTandemPresenceSource } from "../../src/server/ownership/seams.js";
import { resetOwnershipForTests } from "../../src/server/ownership/test-seams.js";
import { TANDEM_OWNER_ID } from "../../src/server/ownership/types.js";
import {
  endSpawn,
  markSpawnStarted,
  ownerHandleBindSnapshotForTests,
  registerSpawn,
  resetOwnerHandleBindForTests,
  type SpawnBind,
} from "../../src/server/sessions/owner-handle-bind.js";
import { allocPort } from "../helpers/alloc-port.js";

/**
 * The bind fact through the real HTTP server's `initialize` (#2358 PR 3a,
 * Requirement 3; Rulings A, B, D7). Handles are supplied by the test and
 * registered as a spawn the way the supervisor does; the fact is read through
 * the test-only snapshot. The launcher half and the chain are in
 * tests/server/launcher/owner-handle-spawn.test.ts.
 */

const MCP_ACCEPT = "application/json, text/event-stream";
const SID = "4c7a9f2e-1b3d-4e5f-8a6b-0c1d2e3f4a5b";
const OTHER_SID = "9e8d7c6b-5a49-4382-9170-6f5e4d3c2b1a";
const handle = (c: string) => `th_${c.repeat(32)}`;
const LIVE = handle("L");

let httpServer: Server | undefined;
let baseUrl: string;
let logs: string[];
let docDir: string | undefined;

beforeEach(async () => {
  logs = [];
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  });
  baseUrl = `http://127.0.0.1:${await allocPort()}`;
});

afterEach(async () => {
  for (const id of [...getOpenDocs().keys()]) await closeDocumentById(id).catch(() => {});
  await closeMcpSession();
  if (httpServer) await new Promise<void>((r) => httpServer?.close(() => r()));
  httpServer = undefined;
  resetOwnershipForTests();
  resetOwnerHandleBindForTests();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  if (docDir) rmSync(docDir, { recursive: true, force: true });
  docDir = undefined;
});

async function boot(flag: "1" | "") {
  vi.stubEnv("TANDEM_OWNERSHIP", flag);
  httpServer = await startMcpServerHttp(Number(new URL(baseUrl).port), "127.0.0.1");
}

function startedSpawn(h = LIVE, sessionId = SID): SpawnBind {
  const s = registerSpawn({ handle: h, sessionId });
  markSpawnStarted(s);
  return s;
}

async function initialize(headers: Record<string, string>): Promise<string> {
  const base = { "Content-Type": "application/json", Accept: MCP_ACCEPT, ...headers };
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: base,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "probe", version: "1.0.0" },
      },
    }),
  });
  expect(res.status).toBe(200);
  const id = res.headers.get("mcp-session-id") ?? "";
  await res.text();
  await post(id, { jsonrpc: "2.0", method: "notifications/initialized" }, headers);
  return id;
}

async function post(sessionId: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: MCP_ACCEPT,
      "mcp-session-id": sessionId,
      ...headers,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.text() };
}

const callTool = (id: string, name: string, args: Record<string, unknown>, headers = {}) =>
  post(
    id,
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } },
    headers,
  );

const bindOf = (id: string) =>
  mcpSessionBindsForTests().find((b) => b.sessionId === id)?.boundSpawn;
const withHandle = (h: string, sid?: string): Record<string, string> => ({
  "X-Tandem-Owner-Handle": h,
  ...(sid !== undefined ? { "X-Claude-Session-Id": sid } : {}),
});
const unboundLines = () =>
  logs.filter((l) => l.includes("presented an owner handle that does not bind"));
const boundLines = () => logs.filter((l) => l.includes("bound to Tandem's Claude's current run"));

describe("flag on: the bind fact (R3)", () => {
  it("binds the live handle with the spawn's session id; the record is claude:<id> as without a handle (Ruling A)", async () => {
    await boot("1");
    const spawn = startedSpawn();
    const id = await initialize(withHandle(LIVE, SID));
    expect(bindOf(id)).toBe(spawn.serial);
    expect(mcpSessionOwnerIdsForTests()).toEqual([`claude:${SID}`]);
    expect(getOwnerRecord(TANDEM_OWNER_ID)).toBeUndefined();
    expect(boundLines()).toHaveLength(1);
    for (const l of logs) {
      expect(l).not.toContain(LIVE);
      expect(l).not.toContain(SID);
    }

    // The bound transport writes; the `tandem` record holds nothing.
    docDir = mkdtempSync(join(tmpdir(), "owner-handle-bind-"));
    const file = join(docDir, "d.md");
    writeFileSync(file, "Hello world\n");
    const opened = await callTool(id, "tandem_open", { filePath: file });
    expect(opened.status).toBe(200);
    const commented = await callTool(id, "tandem_comment", { from: 0, to: 5, text: "c" });
    expect(commented.status).toBe(200);
    expect(commented.body).not.toContain('"error"');
    expect(heldDocumentIds(TANDEM_OWNER_ID)).toEqual([]);
    expect(getOwnerRecord(TANDEM_OWNER_ID)).toBeUndefined();
    expect(heldDocumentIds(`claude:${SID}`).length).toBeGreaterThan(0);
  });

  it.each([
    ["an old spawn's handle", () => handle("O"), SID],
    ["a random well-formed handle", () => handle("R"), SID],
    ["a malformed handle", () => "th_nope", SID],
    ["the live handle with no session id", () => LIVE, undefined],
    ["the live handle with another session id", () => LIVE, OTHER_SID],
  ])("does not bind %s, and the initialize succeeds", async (_n, h, sid) => {
    await boot("1");
    const old = startedSpawn(handle("O"), SID);
    endSpawn(old);
    startedSpawn();
    const id = await initialize(withHandle(h(), sid));
    expect(id).not.toBe("");
    expect(bindOf(id)).toBeNull();
    expect(unboundLines()).toHaveLength(1);
  });

  it("logs one not-bound line for the first of them in a spawn, none for the rest (Ruling D7)", async () => {
    await boot("1");
    startedSpawn();
    for (const [h, sid] of [
      [handle("O"), SID],
      [handle("R"), SID],
      ["th_nope", SID],
      [LIVE, undefined],
      [LIVE, OTHER_SID],
    ] as const) {
      await initialize(withHandle(h, sid));
    }
    expect(unboundLines()).toHaveLength(1);
    // A terminal that sends no handle logs nothing new.
    await initialize({ "X-Claude-Session-Id": OTHER_SID });
    expect(unboundLines()).toHaveLength(1);
    // A new spawn may log once more.
    startedSpawn(handle("N"), SID);
    await initialize(withHandle(handle("R"), SID));
    expect(unboundLines()).toHaveLength(2);
  });

  it("an empty handle header is no handle: it does not count as carried (review item 11)", async () => {
    await boot("1");
    const id = await initialize({ "X-Tandem-Owner-Handle": "", "X-Claude-Session-Id": SID });
    expect(id).not.toBe("");
    expect(bindOf(id)).toBeNull();
    expect(unboundLines()).toHaveLength(0);
  });

  it("with no current spawn, logs at most once a minute", async () => {
    await boot("1");
    vi.useFakeTimers({ toFake: ["Date"] });
    await initialize(withHandle(LIVE, SID));
    await initialize(withHandle(LIVE, SID));
    expect(unboundLines()).toHaveLength(1);
    vi.setSystemTime(Date.now() + 61_000);
    await initialize(withHandle(LIVE, SID));
    expect(unboundLines()).toHaveLength(2);
  });

  it("later requests never change the fact (R3.3)", async () => {
    await boot("1");
    const spawn = startedSpawn();
    const bound = await initialize(withHandle(LIVE, SID));
    const unbound = await initialize({ "X-Claude-Session-Id": SID });
    await callTool(bound, "tandem_listDocuments", {}, withHandle(handle("X"), SID));
    await callTool(bound, "tandem_listDocuments", {});
    await callTool(unbound, "tandem_listDocuments", {}, withHandle(LIVE, SID));
    expect(bindOf(bound)).toBe(spawn.serial);
    expect(bindOf(unbound)).toBeNull();
  });

  it("a re-initialize after a 404 binds again, while the spawn is current", async () => {
    await boot("1");
    const spawn = startedSpawn();
    const first = await initialize(withHandle(LIVE, SID));
    const gone = await post("no-such-session", { jsonrpc: "2.0", id: 9, method: "tools/list" });
    expect(gone.status).toBe(404);
    const again = await initialize(withHandle(LIVE, SID));
    expect(again).not.toBe(first);
    expect(bindOf(again)).toBe(spawn.serial);
  });

  it("an LRU eviction removes a bound transport's fact, and its re-initialize binds again", async () => {
    await boot("1");
    const spawn = startedSpawn();
    const bound = await initialize(withHandle(LIVE, SID));
    // The cap spares Tandem's own Claude, up to half the slots.
    for (let i = 0; i < DEFAULT_MAX_SESSIONS; i++) await initialize({});
    expect(bindOf(bound)).toBe(spawn.serial);
    for (let i = 0; i < DEFAULT_MAX_SESSIONS / 2; i++) await initialize(withHandle(LIVE, SID));
    for (let i = 0; i < DEFAULT_MAX_SESSIONS; i++) await initialize({});
    expect(bindOf(bound)).toBeUndefined();
    expect(ownerHandleBindSnapshotForTests().spawns[0].bound).not.toContain(bound);
    const again = await initialize(withHandle(LIVE, SID));
    expect(bindOf(again)).toBe(spawn.serial);
  });

  it("the idle reaper and a DELETE remove a bound transport's fact", async () => {
    await boot("1");
    startedSpawn();
    const reaped = await initialize(withHandle(LIVE, SID));
    const deleted = await initialize(withHandle(LIVE, SID));
    await fetch(`${baseUrl}/mcp`, {
      method: "DELETE",
      headers: { Accept: MCP_ACCEPT, "mcp-session-id": deleted },
    }).then((r) => r.text());
    expect(bindOf(deleted)).toBeUndefined();
    expect(await reapIdleMcpSessions(-1)).toBeGreaterThan(0);
    expect(bindOf(reaped)).toBeUndefined();
    expect(ownerHandleBindSnapshotForTests().spawns[0].bound).toEqual([]);
  });

  it("after the spawn's teardown the fact is gone for its transports and its handle binds nothing new", async () => {
    await boot("1");
    const spawn = startedSpawn();
    const id = await initialize(withHandle(LIVE, SID));
    expect(bindOf(id)).toBe(spawn.serial);
    endSpawn(spawn);
    expect(bindOf(id)).toBeNull();
    const later = await initialize(withHandle(LIVE, SID));
    expect(bindOf(later)).toBeNull();
    // The transport keeps its record (Ruling A: teardown moves nothing).
    expect(mcpSessionOwnerIdsForTests()).toEqual([`claude:${SID}`, `claude:${SID}`]);
  });

  it("a late teardown of an older spawn leaves a newer, bound spawn alone (R4.3, every platform)", async () => {
    await boot("1");
    const older = startedSpawn(handle("O"), SID);
    const newer = startedSpawn(LIVE, SID);
    const id = await initialize(withHandle(LIVE, SID));
    expect(bindOf(id)).toBe(newer.serial);
    endSpawn(older); // the superseded spawn's teardown lands late
    expect(ownerHandleBindSnapshotForTests().current).toBe(newer.serial);
    expect(bindOf(id)).toBe(newer.serial);
    const again = await initialize(withHandle(LIVE, SID));
    expect(bindOf(again)).toBe(newer.serial);
    const stale = await initialize(withHandle(handle("O"), SID));
    expect(bindOf(stale)).toBeNull();
  });

  it("the overlap counter the spawn suites assert on counts a start beside a live earlier spawn", () => {
    startedSpawn(handle("O"), SID);
    expect(ownerHandleBindSnapshotForTests().startOverlaps).toBe(0);
    startedSpawn(LIVE, SID); // the earlier one was never ended
    expect(ownerHandleBindSnapshotForTests().startOverlaps).toBe(1);
  });

  it("a spawn registered but not started binds nothing (Terms: not current)", async () => {
    await boot("1");
    registerSpawn({ handle: LIVE, sessionId: SID });
    const id = await initialize(withHandle(LIVE, SID));
    expect(bindOf(id)).toBeNull();
  });

  it("a teardown landing during registry.add's await is not recorded as bound (R3.9)", async () => {
    await boot("1");
    const spawn = startedSpawn();
    // Fill the registry so the next add awaits an LRU eviction, and end the
    // spawn from inside that eviction's removal.
    for (let i = 0; i < DEFAULT_MAX_SESSIONS; i++) await initialize({});
    const origError = console.error as unknown as (...a: unknown[]) => void;
    vi.mocked(console.error).mockImplementation((...args: unknown[]) => {
      const line = args.map(String).join(" ");
      if (line.includes(`cap (${DEFAULT_MAX_SESSIONS}) reached — evicting`)) endSpawn(spawn);
      logs.push(line);
      void origError;
    });
    const id = await initialize(withHandle(LIVE, SID));
    expect(id).not.toBe("");
    expect(bindOf(id)).toBeNull();
    expect(boundLines()).toHaveLength(0);
    expect(mcpSessionOwnerIdsForTests()).toContain(`claude:${SID}`);
  });
});

describe("flag off: the server ignores the header", () => {
  it("no fact, no log line, no state", async () => {
    await boot("");
    startedSpawn();
    const id = await initialize(withHandle(LIVE, SID));
    await initialize(withHandle("th_nope", SID));
    expect(mcpSessionBindsForTests().every((b) => b.boundSpawn === null)).toBe(true);
    expect(bindOf(id)).toBeNull();
    expect(boundLines()).toHaveLength(0);
    expect(unboundLines()).toHaveLength(0);
    expect(ownerHandleBindSnapshotForTests().spawns[0].bound).toEqual([]);
  });
});

describe("rule 0 with the own-spawn seam set: the record is chosen after the bind (#2358 PR 3b-2b3a)", () => {
  // Nothing in `src` sets the seam in 3b-2b3a; these set it to prove the
  // routing that 3b-2b4 switches on.
  const seam = () =>
    setOwnSpawnSource(
      () => ({ n: 7, sessionId: SID }),
      (id) => id === SID,
    );
  const normalized = () => logs.map((l) => l.replace(/#[0-9a-f]{8}/g, "#<id>"));

  it("a bound transport lands on tandem; an unbound one with the spawn's id on spawn:<n>", async () => {
    await boot("1");
    seam();
    startedSpawn();
    const bound = await initialize(withHandle(LIVE, SID));
    const forger = await initialize({ "X-Claude-Session-Id": SID.toUpperCase() });
    const owners = new Map(
      mcpSessionBindsForTests().map((b, i) => [b.sessionId, mcpSessionOwnerIdsForTests()[i]]),
    );
    expect(owners.get(bound)).toBe(TANDEM_OWNER_ID);
    expect(owners.get(forger)).toBe("spawn:7");
    expect(getOwnerRecord(TANDEM_OWNER_ID)?.recordKind).toBe("tandem");
    expect(getOwnerRecord("spawn:7")?.recordKind).toBe("unbound-child");
  });

  it("a candidate revoked at confirm (teardown during registry.add's await) never lands on tandem", async () => {
    await boot("1");
    seam();
    const spawn = startedSpawn();
    for (let i = 0; i < DEFAULT_MAX_SESSIONS; i++) await initialize({});
    vi.mocked(console.error).mockImplementation((...args: unknown[]) => {
      const line = args.map(String).join(" ");
      if (line.includes(`cap (${DEFAULT_MAX_SESSIONS}) reached — evicting`)) endSpawn(spawn);
      logs.push(line);
    });
    const id = await initialize(withHandle(LIVE, SID));
    expect(bindOf(id)).toBeNull();
    const owners = mcpSessionOwnerIdsForTests();
    expect(owners).not.toContain(TANDEM_OWNER_ID);
    expect(owners).toContain("spawn:7");
    expect(getOwnerRecord(TANDEM_OWNER_ID)).toBeUndefined();
  });

  it("the routed path logs exactly what the unrouted one does", async () => {
    await boot("1");
    logs.length = 0;
    startedSpawn();
    await initialize(withHandle(LIVE, SID));
    await initialize(withHandle(handle("R"), SID));
    const unrouted = normalized();
    await closeMcpSession();
    resetOwnerHandleBindForTests();
    logs.length = 0;
    seam();
    startedSpawn();
    await initialize(withHandle(LIVE, SID));
    await initialize(withHandle(handle("R"), SID));
    expect(normalized()).toEqual(unrouted);
    expect(mcpSessionOwnerIdsForTests()).toEqual([TANDEM_OWNER_ID, "spawn:7"]);
  });

  it("flag off with the seam set: no owner ids, no records, the same logs as without it", async () => {
    await boot("");
    logs.length = 0;
    startedSpawn();
    await initialize(withHandle(LIVE, SID));
    await initialize({ "X-Claude-Session-Id": SID });
    const unset = [...logs];
    await closeMcpSession();
    resetOwnerHandleBindForTests();
    logs.length = 0;
    seam();
    startedSpawn();
    await initialize(withHandle(LIVE, SID));
    await initialize({ "X-Claude-Session-Id": SID });
    // Flag off, `sessionIdForLog` passes raw ids through: compare by shape.
    const shape = (ls: string[]) => ls.map((l) => l.replace(/[0-9a-f-]{36}/g, "<id>"));
    expect(shape(logs)).toEqual(shape(unset));
    expect(mcpSessionOwnerIdsForTests().every((o) => o === undefined)).toBe(true);
    expect(getOwnerRecord(TANDEM_OWNER_ID)).toBeUndefined();
    expect(getOwnerRecord("spawn:7")).toBeUndefined();
  });
});

describe("the unbound-child refusal and teardown re-pointing through the real server (#2358 PR 3b-2b3b)", () => {
  // As above: nothing in `src` sets the seam until 3b-2b4.
  const seam = () =>
    setOwnSpawnSource(
      () => ({ n: 7, sessionId: SID }),
      (id) => id === SID,
    );
  function file(name: string): string {
    docDir ??= mkdtempSync(join(tmpdir(), "owner-handle-bind-"));
    const path = join(docDir, name);
    writeFileSync(path, "Hello world\n");
    return path;
  }
  const docIdOf = (path: string) =>
    [...getOpenDocs().values()].find((d) => d.filePath === path)?.id as string;

  it("a write and a tandem_open take by the spawn's unbound-child record are refused on Tandem's Claude's document, and not elsewhere", async () => {
    await boot("1");
    seam();
    setTandemPresenceSource(() => true);
    startedSpawn();
    const bound = await initialize(withHandle(LIVE, SID));
    const forger = await initialize({ "X-Claude-Session-Id": SID });
    const terminal = await initialize({ "X-Claude-Session-Id": OTHER_SID });
    const tandems = file("tandems.md");
    expect((await callTool(bound, "tandem_open", { filePath: tandems })).status).toBe(200);
    const tandemsId = docIdOf(tandems);
    expect(heldDocumentIds(TANDEM_OWNER_ID)).toEqual([tandemsId]);

    const write = await callTool(forger, "tandem_comment", {
      documentId: tandemsId,
      from: 0,
      to: 5,
      text: "c",
    });
    expect(write.body).toContain("NOT_DOC_OWNER");
    expect(write.body).toContain('\\"reason\\":\\"unbound-child\\"');
    expect(write.body).toContain("Tandem's Claude answers this document.");
    const take = await callTool(forger, "tandem_open", { filePath: tandems });
    expect(take.body).toContain('\\"reason\\":\\"unbound-child\\"');
    expect(heldDocumentIds(TANDEM_OWNER_ID)).toEqual([tandemsId]);

    // An ordinary terminal still takes it by tandem_open, as before.
    const terminals = file("terminals.md");
    await callTool(terminal, "tandem_open", { filePath: terminals });
    const held = await callTool(forger, "tandem_comment", {
      documentId: docIdOf(terminals),
      from: 0,
      to: 5,
      text: "c",
    });
    expect(held.body).toContain('\\"reason\\":\\"held\\"');

    // A document nobody holds: the child record opens and writes like a terminal.
    const nobodys = file("nobodys.md");
    const opened = await callTool(forger, "tandem_open", { filePath: nobodys });
    expect(opened.body).not.toContain("NOT_DOC_OWNER");
    expect(heldDocumentIds("spawn:7")).toEqual([docIdOf(nobodys)]);
  });

  it("a spawn's teardown re-points its bound transports to private records, and tandem keeps its documents", async () => {
    await boot("1");
    seam();
    setTandemPresenceSource(() => true);
    const spawn = startedSpawn();
    const bound = await initialize(withHandle(LIVE, SID));
    const forger = await initialize({ "X-Claude-Session-Id": SID });
    const tandems = file("tandems.md");
    await callTool(bound, "tandem_open", { filePath: tandems });
    endSpawn(spawn);
    const owners = new Map(
      mcpSessionBindsForTests().map((b, i) => [b.sessionId, mcpSessionOwnerIdsForTests()[i]]),
    );
    expect(owners.get(bound)).toBe(`private:${bound}`);
    expect(getOwnerRecord(`private:${bound}`)?.recordKind).toBe("child-private");
    expect(owners.get(forger)).toBe("spawn:7");
    expect(heldDocumentIds(TANDEM_OWNER_ID)).toEqual([docIdOf(tandems)]);
    // The re-pointed transport now meets the unbound-child refusal there.
    const write = await callTool(bound, "tandem_comment", {
      documentId: docIdOf(tandems),
      from: 0,
      to: 5,
      text: "c",
    });
    expect(write.body).toContain('\\"reason\\":\\"unbound-child\\"');
  });

  it("seam unset: a spawn's teardown moves no transport", async () => {
    await boot("1");
    const spawn = startedSpawn();
    const bound = await initialize(withHandle(LIVE, SID));
    const before = mcpSessionOwnerIdsForTests();
    endSpawn(spawn);
    expect(mcpSessionOwnerIdsForTests()).toEqual(before);
    expect(before).toEqual([`claude:${SID}`]);
    expect(getOwnerRecord(`private:${bound}`)).toBeUndefined();
  });
});
