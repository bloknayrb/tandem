/**
 * Counts how often an open document changes on the server while nobody edits
 * it (tech-debt plan step B1; results in `docs/perf-gate-results.md`).
 *
 *   npm run build && node scripts/measure-idle-changes.mjs
 *
 * A skip of unchanged documents in the 60-second save is only worth building if
 * an idle document really stays still: a same-value `map.set` is a change too.
 * This starts the built server on the product's own ports (the built client
 * knows no others), opens one file, and watches the document room and the
 * control room from a second sync connection through three windows: no client,
 * a browser with the document open, and a browser plus an MCP session that
 * polls `tandem_checkInbox` every 20 seconds.
 *
 * It refuses to start when anything answers on the product's ports, so it
 * never touches a running Tandem, and it uses a throwaway app-data directory.
 * Set PLAYWRIGHT_CHROMIUM to a browser binary if Playwright's own is missing.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { chromium } from "@playwright/test";
import WebSocket from "ws";
import * as Y from "yjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WS_PORT = 3478;
const MCP_PORT = 3479;
const BASE = `http://127.0.0.1:${MCP_PORT}`;
const TOKEN = "measure-token-0123456789abcdef0123456789abcdef";
const CTRL_ROOM = "__tandem_ctrl__"; // src/shared/constants.ts
const IDLE_MS = Number(process.env.IDLE_MS ?? 180_000);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (
  await fetch(`${BASE}/health`).then(
    () => true,
    () => false,
  )
) {
  console.error(`Something already answers on ${BASE}. Stop it first; this never shares a server.`);
  process.exit(1);
}

const appData = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-idle-"));
const file = path.join(appData, "idle.md");
fs.writeFileSync(
  file,
  `# Idle\n\n${"A paragraph of ordinary text for an idle document.\n\n".repeat(200)}`,
);
const server = spawn(process.execPath, [path.join(ROOT, "dist/server/index.js")], {
  env: {
    ...process.env,
    TANDEM_APP_DATA_DIR: appData,
    TANDEM_PORT: String(WS_PORT),
    TANDEM_MCP_PORT: String(MCP_PORT),
    TANDEM_DISABLE_LAUNCHER: "1",
    TANDEM_AUTH_TOKEN: TOKEN,
  },
  stdio: "ignore",
});
const headers = {
  "content-type": "application/json",
  authorization: `Bearer ${TOKEN}`,
  origin: BASE,
};

/** A sync connection that counts the remote changes it receives, by shared type. */
function watch(room, generationId) {
  class OriginSocket extends WebSocket {
    constructor(url, protocols) {
      super(url, protocols, { origin: BASE });
    }
  }
  const doc = new Y.Doc();
  const seen = { changes: 0, where: {} };
  const provider = new HocuspocusProvider({
    url: `ws://127.0.0.1:${WS_PORT}`,
    name: room,
    document: doc,
    token: generationId,
    WebSocketPolyfill: OriginSocket,
  });
  doc.on("afterTransaction", (tr) => {
    if (tr.local || tr.changed.size === 0) return;
    seen.changes++;
    for (const type of tr.changed.keys()) {
      let top = type;
      while (top._item?.parent) top = top._item.parent;
      const name = [...doc.share].find(([, shared]) => shared === top)?.[0] ?? "?";
      seen.where[name] = (seen.where[name] ?? 0) + 1;
    }
  });
  return { provider, seen };
}

try {
  for (let i = 0; i < 60; i++) {
    if (
      await fetch(`${BASE}/health`).then(
        (r) => r.ok,
        () => false,
      )
    )
      break;
    await sleep(500);
  }
  const info = await (await fetch(`${BASE}/api/info`, { headers })).json();
  const opened = await (
    await fetch(`${BASE}/api/open`, {
      method: "POST",
      headers,
      body: JSON.stringify({ filePath: file }),
    })
  ).json();
  const rooms = [
    watch(opened.data.documentId, info.generationId),
    watch(CTRL_ROOM, info.generationId),
  ];
  await sleep(3000);
  if (!rooms.every((room) => room.provider.isSynced)) throw new Error("the watcher did not sync");

  const idle = async (label, ms) => {
    for (const room of rooms) Object.assign(room.seen, { changes: 0, where: {} });
    await sleep(ms);
    const [docRoom, ctrlRoom] = rooms.map(
      (room) => `${room.seen.changes} ${JSON.stringify(room.seen.where)}`,
    );
    console.log(`| ${label} | ${ms / 1000} s | ${docRoom} | ${ctrlRoom} |`);
  };
  console.log("| Window | Length | Document room changes | Control room changes |");
  console.log("|---|---|---|---|");
  await idle("no client", 30_000);

  const browser = await chromium.launch(
    process.env.PLAYWRIGHT_CHROMIUM ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM } : {},
  );
  const page = await browser.newPage();
  await page.goto(`${BASE}/`);
  await page.locator(".ProseMirror").first().waitFor({ timeout: 30_000 });
  await sleep(10_000); // the page's own start-up writes (mode, tab list) are not idle time
  await idle("browser, document open", IDLE_MS);

  let session = null;
  let id = 0;
  const rpc = async (method, params, notification = false) => {
    const res = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: {
        ...headers,
        accept: "application/json, text/event-stream",
        ...(session ? { "mcp-session-id": session, "mcp-protocol-version": "2025-06-18" } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method,
        params,
        ...(notification ? {} : { id: ++id }),
      }),
    });
    session = res.headers.get("mcp-session-id") ?? session;
    return res.text();
  };
  const init = await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "claude-code", version: "2.1.400" },
  });
  if (!init.includes('"serverInfo"'))
    throw new Error(`the MCP session was refused: ${init.slice(0, 200)}`);
  await rpc("notifications/initialized", {}, true);
  await rpc("tools/call", { name: "tandem_status", arguments: {} });
  await sleep(5000); // the session's first calls are not idle time either
  const poll = setInterval(() => {
    rpc("tools/call", { name: "tandem_checkInbox", arguments: {} }).catch(() => {});
  }, 20_000);
  await idle("browser + polling MCP session", IDLE_MS);
  clearInterval(poll);

  // Control: a real change must be counted, or the zeros above mean nothing.
  for (const room of rooms) Object.assign(room.seen, { changes: 0, where: {} });
  const second = path.join(appData, "second.md");
  fs.writeFileSync(second, "# Second\n");
  await fetch(`${BASE}/api/open`, {
    method: "POST",
    headers,
    body: JSON.stringify({ filePath: second }),
  });
  await sleep(2000);
  if (rooms[1].seen.changes === 0)
    throw new Error("the watcher missed a real change (opening a file)");
  console.log(
    `Control: opening a second file was seen as ${rooms[1].seen.changes} control room change(s).`,
  );
  await browser.close();
} finally {
  server.kill();
  await sleep(500);
  fs.rmSync(appData, { recursive: true, force: true });
}
process.exit(0);
