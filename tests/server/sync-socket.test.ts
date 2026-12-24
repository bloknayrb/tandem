import { once } from "node:events";
import http from "node:http";
import { PassThrough } from "node:stream";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import * as Y from "yjs";
import { docIdFromPath } from "../../src/server/mcp/document-model.js";
import { clientConnectionOf } from "../../src/server/yjs/client-origin.js";
import {
  getDocument,
  getOrCreateDocument,
  type HocuspocusServer,
  installHocuspocusLifecycle,
  releaseUnservedDocument,
  removeDocument,
  resetHocuspocusLifecycleForTesting,
  startHocuspocus,
} from "../../src/server/yjs/provider.js";
import { PING_INTERVAL_MS, roomOfFrame } from "../../src/server/yjs/sync-socket.js";
import { CTRL_ROOM } from "../../src/shared/constants.js";
import { allocPort } from "../helpers/alloc-port.js";
import { LoopbackOriginWebSocket } from "../helpers/loopback-origin-websocket.js";

/**
 * The listener Tandem runs under `@hocuspocus/server` 4, over real sockets.
 * What the library's own `Server` would have done, or 2.x did, and the bare
 * `Hocuspocus` class does not.
 */

const ORIGIN = "http://127.0.0.1";
const GEN = "gen-current";

let hp: HocuspocusServer;
let port: number;
let kept: Set<string>;
let onSwap: (name: string, doc: Y.Doc) => void;
let onUnload: () => void;
const providers: HocuspocusProvider[] = [];
const sockets: WebSocket[] = [];

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  kept = new Set();
  onSwap = () => {};
  onUnload = () => {};
  installHocuspocusLifecycle({
    shouldKeepDocument: (name) => kept.has(name) || name === CTRL_ROOM,
    onDocSwapped: (name, doc) => onSwap(name, doc),
    onDocUnloaded: () => onUnload(),
    expectedGenerationToken: () => GEN,
  });
  port = await allocPort();
  hp = await startHocuspocus(port);
});

afterEach(async () => {
  vi.useRealTimers();
  for (const provider of providers.splice(0)) provider.destroy();
  for (const ws of sockets.splice(0)) ws.terminate();
  await hp.destroy();
  removeDocument(CTRL_ROOM);
  resetHocuspocusLifecycleForTesting();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function openProvider(name: string, document = new Y.Doc()): HocuspocusProvider {
  const provider = new HocuspocusProvider({
    url: `ws://127.0.0.1:${port}`,
    name,
    document,
    token: GEN,
    WebSocketPolyfill: LoopbackOriginWebSocket,
    delay: 100,
    minDelay: 100,
    jitter: false,
  });
  providers.push(provider);
  return provider;
}

async function openRaw(options: WebSocket.ClientOptions = {}): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { origin: ORIGIN, ...options });
  sockets.push(ws);
  await once(ws, "open");
  return ws;
}

/** Restart the server on a clock the test moves; the sockets stay real. */
async function underFakeClock(): Promise<void> {
  await hp.destroy();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  hp = await startHocuspocus(port);
}

/** A frame for `room`; every length here fits a one-byte varint. */
const frame = (room: string, ...rest: number[]) =>
  Uint8Array.from([Buffer.byteLength(room), ...Buffer.from(room), ...rest]);
const auth = (room: string, token: string) =>
  frame(room, 2, 0, token.length, ...Buffer.from(token));
function update(room: string, key: string): Uint8Array {
  const doc = new Y.Doc();
  doc.getMap("m").set(key, 1);
  const bytes = Y.encodeStateAsUpdate(doc);
  return frame(room, 0, 2, bytes.length, ...bytes);
}

const mapOf = (name: string) => getDocument(name)?.getMap("m").toJSON() ?? {};
const settle = (ms = 200) => new Promise((resolve) => setTimeout(resolve, ms));

describe("the listener", () => {
  it("binds this computer only, whatever the MCP bind host says", async () => {
    vi.stubEnv("TANDEM_BIND_HOST", "0.0.0.0");
    const other = await startHocuspocus(await allocPort());
    try {
      expect(other.httpServer.address()).toMatchObject({ address: "127.0.0.1" });
      expect(hp.httpServer.address()).toMatchObject({ address: "127.0.0.1" });
    } finally {
      await other.destroy();
    }
  });

  it.each([
    ["another site", "http://evil.example"],
    ["an opaque origin", "null"],
    ["no origin", undefined],
  ])("answers the handshake of %s with 403, and keeps running", async (_label, origin) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, origin ? { origin } : {});
    ws.on("error", () => {});
    const [, res] = await once(ws, "unexpected-response");
    expect(res.statusCode).toBe(403);
    await openRaw();
  });

  it("survives a refused peer that resets the connection", () => {
    // Node takes its own error listener off before `upgrade`; without ours the
    // reset is an uncaught exception, which ends the process. Emitted by hand,
    // because a real reset seldom lands in that window.
    const refused = new PassThrough();
    hp.httpServer.emit("upgrade", { headers: {}, socket: {} }, refused, Buffer.alloc(0));
    expect(refused.destroyed).toBe(true);
    expect(() => refused.emit("error", new Error("read ECONNRESET"))).not.toThrow();
  });

  it("answers a plain request instead of holding it", async () => {
    const [res] = await once(http.get(`http://127.0.0.1:${port}/`), "response");
    expect(res.statusCode).toBe(426);
    res.resume();
  });
});

describe("the room a frame names", () => {
  it("admits CTRL_ROOM and every id a path makes", () => {
    const paths = [
      "/a/notes.md",
      "C:\\Büro\\Q4 (final).md",
      "/.md",
      "/日本語.txt",
      "upload://x/a.b.md",
    ];
    for (const room of [CTRL_ROOM, ...paths.map(docIdFromPath)]) {
      expect(roomOfFrame(frame(room, 0))).toBe(room);
    }
  });

  it.each([
    ["an escape sequence", "a\u001b]0;x\u0007-1"],
    ["a line feed", "a-1\nforged"],
    ["a session suffix", "a-1\0session"],
    ["an object's own members", "constructor"],
    ["the prototype", "__proto__"],
    ["an overlong name", `${"a".repeat(80)}-1`],
    ["nothing", ""],
  ])("refuses %s", (_label, room) => {
    expect(roomOfFrame(frame(room, 0))).toBeNull();
  });

  it("refuses a frame shorter than the name it declares", () => {
    expect(roomOfFrame(Uint8Array.from([40, ...Buffer.from("a-b")]))).toBeNull();
    expect(roomOfFrame(new Uint8Array())).toBeNull();
  });

  it("closes the socket that sent one", async () => {
    const ws = await openRaw();
    ws.send(auth("__proto__", GEN));
    const [code] = await once(ws, "close");
    expect(code).toBe(1008);
  });
});

describe("a refused token", () => {
  it.each([CTRL_ROOM, "refused-1"])("ends the socket's say in %s", async (room) => {
    getOrCreateDocument(room);
    const ws = await openRaw();
    ws.send(update(room, "early"));
    ws.send(auth(room, "gen-previous"));
    await once(ws, "message"); // PermissionDenied
    ws.send(update(room, "late"));
    ws.send(auth(room, GEN));
    await settle();
    expect(mapOf(room)).toEqual({});

    // Control: the same frames on a socket that was never refused do land.
    const good = await openRaw();
    good.send(update(room, "early"));
    good.send(auth(room, GEN));
    await expect.poll(() => mapOf(room)).toEqual({ early: 1 });
  });
});

describe("closing", () => {
  it("closes a refused socket within 30 s, which the client's recovery relies on", async () => {
    await underFakeClock();
    const ws = await openRaw();
    ws.send(auth("refused-2", "gen-previous"));
    await once(ws, "message");
    const closed = once(ws, "close");
    await vi.advanceTimersByTimeAsync(30_000);
    await closed;
  });

  it("closes the socket with its document, so the client syncs again at once", async () => {
    getOrCreateDocument("server-close-1");
    kept.add("server-close-1");
    const provider = openProvider("server-close-1");
    await expect.poll(() => provider.isSynced).toBe(true);

    // The provider would notice an open, silent socket by itself after 30 s, so
    // only a prompt close shows that ours works.
    const closed = new Promise((resolve) => provider.on("disconnect", resolve));
    hp.hocuspocus.closeConnections("server-close-1");
    provider.document.getMap("m").set("between", 1);
    await Promise.race([
      closed,
      settle(5000).then(() => Promise.reject(new Error("the socket stayed open"))),
    ]);
    await expect.poll(() => mapOf("server-close-1"), { timeout: 5000 }).toEqual({ between: 1 });
    await expect.poll(() => provider.unsyncedChanges).toBe(0);
  });

  it("keeps a client that only answers pings, and drops one that does not", async () => {
    await underFakeClock();
    const quiet = await openRaw();
    const dead = await openRaw({ autoPong: false });
    for (const ws of [quiet, dead]) {
      ws.send(auth("idle-1", GEN));
      await once(ws, "message");
    }
    await settle();
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS);
      await settle(50); // the pongs travel over real sockets
    }
    expect(dead.readyState).toBe(WebSocket.CLOSED);
    expect(quiet.readyState).toBe(WebSocket.OPEN);
  });
});

it("sends the server's answer to a write before it acknowledges the write", async () => {
  // The chat and reply undos answer a client's write from an observer. The
  // client must not read "all synced" while it still shows what was undone.
  onSwap = (_name, doc) => {
    doc.getMap("m").observe((_event, txn) => {
      if (clientConnectionOf(txn.origin)) doc.getMap("answer").set("k", 1);
    });
  };
  const ws = await openRaw();
  ws.send(auth("order-1", GEN));
  await expect.poll(() => getDocument("order-1")).toBeDefined();
  await settle();

  const types: string[] = [];
  ws.on("message", (raw: Buffer) => {
    const [type, step] = raw.subarray(1 + raw[0]);
    if (type === 0 && step === 2) types.push("update");
    if (type === 8) types.push("acknowledgement");
  });
  ws.send(update("order-1", "typed"));
  await expect.poll(() => types).toContain("acknowledgement");
  expect(types).toEqual(["update", "update", "acknowledgement"]);
});

describe("loading a room", () => {
  it.each([CTRL_ROOM, "open-doc-1"])(
    "keeps %s's content when the load fails, and serves it to the next try",
    async (room) => {
      kept.add(room);
      getOrCreateDocument(room).getMap("m").set("unsaved", 1);
      let failures = 0;
      onSwap = () => {
        if (failures++ === 0) throw new Error("observer attach failed");
        expect(mapOf(room)).toEqual({ unsaved: 1 });
      };
      const provider = openProvider(room);
      await expect.poll(() => failures).toBeGreaterThanOrEqual(1);
      expect(mapOf(room)).toEqual({ unsaved: 1 });

      // The failed load closed the socket, so the provider is back quickly.
      await expect.poll(() => provider.isSynced, { timeout: 5000 }).toBe(true);
      expect(provider.document.getMap("m").toJSON()).toEqual({ unsaved: 1 });
    },
  );

  it("forgets a document nobody tracks when its load fails", async () => {
    onSwap = () => {
      onSwap = () => {};
      throw new Error("observer attach failed");
    };
    const ws = await openRaw();
    ws.send(auth("untracked-1", GEN));
    await once(ws, "close");
    expect(getDocument("untracked-1")).toBeUndefined();
  });

  it("forgets an unloaded document even when the unload callback throws", async () => {
    onUnload = () => {
      throw new Error("detach failed");
    };
    const provider = openProvider("unload-1");
    await expect.poll(() => provider.isSynced).toBe(true);
    provider.destroy();
    await expect.poll(() => getDocument("unload-1")).toBeUndefined();
  });

  it("does not release a document while its room is loading (#1982)", async () => {
    // Hocuspocus 4 lists a room in `documents` only once its load is done, and
    // our map holds the room's document before that.
    let finishLoad = () => {};
    const held = new Promise<void>((resolve) => {
      finishLoad = resolve;
    });
    hp.hocuspocus.configuration.extensions.push({ onLoadDocument: () => held });
    const provider = openProvider("loading-1");
    await expect.poll(() => getDocument("loading-1")).toBeDefined();
    const loading = getDocument("loading-1");
    expect(hp.hocuspocus.documents.has("loading-1")).toBe(false);
    expect(releaseUnservedDocument("loading-1")).toBe(false);

    finishLoad();
    await expect.poll(() => provider.isSynced).toBe(true);
    expect(getDocument("loading-1")).toBe(loading);
    expect(releaseUnservedDocument("loading-1")).toBe(false);
  });
});
