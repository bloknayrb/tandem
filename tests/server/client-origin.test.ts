import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import * as Y from "yjs";
import { clientConnectionOf } from "../../src/server/yjs/client-origin.js";
import {
  getDocument,
  type HocuspocusServer,
  installHocuspocusLifecycle,
  resetHocuspocusLifecycleForTesting,
  startHocuspocus,
} from "../../src/server/yjs/provider.js";
import { allocPort } from "../helpers/alloc-port.js";
import { clientOrigin } from "../helpers/client-origin.js";

class LoopbackOriginWebSocket extends WebSocket {
  constructor(url: string | URL) {
    super(url, [], { headers: { Origin: "http://127.0.0.1" } });
  }
}

describe("clientConnectionOf", () => {
  let hp: HocuspocusServer | undefined;
  let provider: HocuspocusProvider | undefined;

  afterEach(async () => {
    provider?.destroy();
    await hp?.destroy();
    resetHocuspocusLifecycleForTesting();
  });

  it("recognises a real client's writes: what it held before syncing, and a later edit", async () => {
    const port = await allocPort();
    installHocuspocusLifecycle({
      shouldKeepDocument: () => false,
      onDocSwapped: (_name, doc) => {
        doc.on("update", (_update: Uint8Array, origin: unknown) => origins.push(origin));
      },
      onDocUnloaded: () => {},
      expectedGenerationToken: () => "gen",
    });
    const origins: unknown[] = [];
    hp = await startHocuspocus(port);

    const doc = new Y.Doc();
    doc.getMap("m").set("before", 1); // reaches the server in a SyncStep2
    provider = new HocuspocusProvider({
      url: `ws://127.0.0.1:${port}`,
      name: "client-origin",
      document: doc,
      token: "gen",
      WebSocketPolyfill: LoopbackOriginWebSocket,
    });
    await expect.poll(() => getDocument("client-origin")?.getMap("m").get("before")).toBe(1);
    doc.getMap("m").set("after", 2); // and this in an Update
    await expect.poll(() => getDocument("client-origin")?.getMap("m").get("after")).toBe(2);

    expect(origins.length).toBeGreaterThanOrEqual(2);
    for (const origin of origins) {
      expect(clientConnectionOf(origin)).not.toBeNull();
      // The fake every other suite uses has the same shape.
      expect(origin).toMatchObject({ source: clientOrigin("x").source });
    }
    expect(clientConnectionOf(clientOrigin("x"))?.socketId).toBe("x");
  });

  it.each([
    ["no origin", null],
    ["undefined", undefined],
    ["a server write's tag", "mcp"],
    ["the 2.x shape", { socketId: "x" }],
    ["a direct connection", { source: "local", connection: { socketId: "x" } }],
    ["a missing connection", { source: "connection" }],
    ["a connection with no id", { source: "connection", connection: {} }],
  ])("answers null for %s", (_label, origin) => {
    expect(clientConnectionOf(origin)).toBeNull();
  });
});

/**
 * The bug class: a reader of the origin's shape fails silently when the
 * library changes it, because the write then looks like the server's own.
 */
it("only the helper reads the origin's shape, and only the shared fake builds it", async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const using = async (dir: string, pattern: RegExp) => {
    const hits: string[] = [];
    for (const file of await fs.readdir(path.join(root, dir), { recursive: true })) {
      if (!/\.(ts|svelte)$/.test(file)) continue;
      const source = (await fs.readFile(path.join(root, dir, file), "utf8"))
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
      if (pattern.test(source)) hits.push(file.replace(/\\/g, "/"));
    }
    return hits.sort();
  };
  // `mode.ts` prints the id of the connection the helper returned.
  expect(await using("src", /socketId/)).toEqual(["server/mode.ts", "server/yjs/client-origin.ts"]);
  expect(await using("src", /origin\b[^\n]*\bsocketId/)).toEqual([]);
  expect(await using("tests", /\{\s*socketId\b/)).toEqual([
    "helpers/client-origin.ts",
    "server/client-origin.test.ts",
  ]);
});
