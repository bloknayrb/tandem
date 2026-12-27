/**
 * Counts how often an open document changes on the server while nobody edits
 * it (tech-debt plan step B1; results in `docs/perf-gate-results.md`).
 *
 *   npx tsx scripts/perf-build.ts && npx tsx scripts/measure-idle-changes.ts
 *
 * A skip of unchanged documents in the 60-second save is only worth building if
 * an idle document really stays still: a same-value `map.set` is a change too.
 * This starts the built server on the perf harness's reserved ports
 * (`scripts/test-ports.ts`, never the product's) with the perf client build
 * that knows those ports, opens one file, and watches the document room and
 * the control room from a second sync connection through three windows: no
 * client, a browser with the document open, and a browser plus an MCP session
 * that polls `tandem_checkInbox` every 20 seconds.
 *
 * What it counts is every Y.Doc update the server sends for a room. The plan's
 * step B2 keys its skip on that same `update` event of the server's own Y.Doc,
 * so a write that changes nothing and sends nothing is a change to neither.
 *
 * It refuses to start when any of its three ports is taken, and it uses a
 * throwaway app-data directory. Set PLAYWRIGHT_CHROMIUM to a browser binary if
 * Playwright's own is missing.
 */
import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { type Browser, chromium } from "@playwright/test";
import WebSocket from "ws";
import * as Y from "yjs";
import { CTRL_ROOM, TANDEM_DISABLE_FIRST_RUN_WIZARD_ENV } from "../src/shared/constants";
import { PREVIEW_PORT } from "../tests/perf/playwright.config";
import { PERF_MCP_PORT, PERF_WS_PORT } from "./test-ports";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WS_PORT = PERF_WS_PORT;
const MCP_PORT = PERF_MCP_PORT;
const BASE = `http://127.0.0.1:${MCP_PORT}`;
const PAGE = `http://127.0.0.1:${PREVIEW_PORT}`;
const TOKEN = "measure-token-0123456789abcdef0123456789abcdef";
const IDLE_MS = Number(process.env.IDLE_MS ?? 180_000);
const POLL_MS = 20_000;
if (!Number.isFinite(IDLE_MS) || IDLE_MS < 2 * POLL_MS) {
  console.error(
    `IDLE_MS must be a number of milliseconds, 40000 or more; got "${process.env.IDLE_MS}".`,
  );
  process.exit(1);
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Does anything accept a connection on this loopback port? A plain socket, so no proxy is asked. */
const taken = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });

for (const port of [WS_PORT, MCP_PORT, PREVIEW_PORT]) {
  if (await taken(port)) {
    console.error(`Port ${port} is taken. Stop what holds it first; this never shares a server.`);
    process.exit(1);
  }
}
for (const built of ["dist/server/index.js", "dist/perf-client/index.html"]) {
  if (!fs.existsSync(path.join(ROOT, built))) {
    console.error(`${built} is missing. Run \`npx tsx scripts/perf-build.ts\` first.`);
    process.exit(1);
  }
}

const appData = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-idle-"));
const file = path.join(appData, "idle.md");
fs.writeFileSync(
  file,
  `# Idle\n\n${"A paragraph of ordinary text for an idle document.\n\n".repeat(200)}`,
);
const server = spawn(process.execPath, [path.join(ROOT, "dist/server/index.js")], {
  env: {
    // No TANDEM_* setting of the caller's shell reaches the measured server.
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("TANDEM_")),
    ),
    TANDEM_NO_SAMPLE: "1", // only the measured file is open
    [TANDEM_DISABLE_FIRST_RUN_WIZARD_ENV]: "1", // the editor, not the first-run wizard over it
    TANDEM_APP_DATA_DIR: appData,
    TANDEM_PORT: String(WS_PORT),
    TANDEM_MCP_PORT: String(MCP_PORT),
    TANDEM_DISABLE_LAUNCHER: "1",
    TANDEM_AUTH_TOKEN: TOKEN,
  },
  stdio: ["ignore", "ignore", "pipe"],
});
// Vite itself, not through npx: stopping npx would leave the preview running.
const preview = spawn(
  process.execPath,
  [
    path.join(ROOT, "node_modules/vite/bin/vite.js"),
    "preview",
    "--outDir",
    "dist/perf-client",
    "--host",
    "127.0.0.1",
    "--port",
    `${PREVIEW_PORT}`,
    "--strictPort",
  ],
  { cwd: ROOT, stdio: ["ignore", "ignore", "pipe"] },
);
/** The last of what a child wrote to stderr, and whether it has gone. */
function follow(child: ChildProcess) {
  const state = { stderr: "", exited: false };
  child.stderr?.on("data", (chunk) => {
    state.stderr = (state.stderr + chunk).slice(-2000);
  });
  child.once("exit", () => {
    state.exited = true;
  });
  return state;
}
const children = [
  { name: "the server", url: `${BASE}/health`, state: follow(server) },
  { name: "the client preview", url: PAGE, state: follow(preview) },
];
const headers = {
  "content-type": "application/json",
  authorization: `Bearer ${TOKEN}`,
  origin: PAGE,
};

/** A sync connection that counts the remote changes it receives, by shared type. */
function watch(room: string, generationId: string) {
  class OriginSocket extends WebSocket {
    constructor(url: string, protocols?: string | string[]) {
      super(url, protocols, { origin: PAGE });
    }
  }
  const doc = new Y.Doc();
  const seen = { changes: 0, where: {} as Record<string, number> };
  const provider = new HocuspocusProvider({
    url: `ws://127.0.0.1:${WS_PORT}`,
    name: room,
    document: doc,
    token: generationId,
    WebSocketPolyfill: OriginSocket,
  });
  // Every update the server sends counts, also one that changes no shared type.
  doc.on("update", (_update, _origin, _doc, tr) => {
    if (tr.local) return;
    seen.changes++;
    for (const type of tr.changed.keys()) {
      // biome-ignore lint/suspicious/noExplicitAny: Yjs keeps a type's parent on a private field
      let top: any = type;
      while (top._item?.parent) top = top._item.parent;
      const name = [...doc.share].find(([, shared]) => shared === top)?.[0] ?? "?";
      seen.where[name] = (seen.where[name] ?? 0) + 1;
    }
  });
  return { provider, seen, doc };
}

let browser: Browser | null = null;
let poll: NodeJS.Timeout | null = null;
let rooms: ReturnType<typeof watch>[] = [];

try {
  for (const child of children) {
    let ready = false;
    for (let i = 0; i < 120 && !ready && !child.state.exited; i++) {
      ready = await fetch(child.url, { signal: AbortSignal.timeout(2000) }).then(
        (r) => r.ok,
        () => false,
      );
      if (!ready) await sleep(500);
    }
    if (!ready) {
      throw new Error(
        `${child.name} ${child.state.exited ? "stopped" : "did not answer"} at ${child.url}:\n${child.state.stderr}`,
      );
    }
  }
  const info = await (await fetch(`${BASE}/api/info`, { headers })).json();
  const opened = await (
    await fetch(`${BASE}/api/open`, {
      method: "POST",
      headers,
      body: JSON.stringify({ filePath: file }),
    })
  ).json();
  if (!opened?.data?.documentId)
    throw new Error(`the file did not open: ${JSON.stringify(opened)}`);
  rooms = [watch(opened.data.documentId, info.generationId), watch(CTRL_ROOM, info.generationId)];
  await sleep(3000);
  if (!rooms.every((room) => room.provider.isSynced)) throw new Error("the watcher did not sync");
  // The document watcher must hold the file, or it is watching some other, empty room.
  if (!rooms[0].doc.getXmlFragment("default").toString().includes("ordinary text"))
    throw new Error("the document watcher did not receive the file's text");

  const idle = async (label: string, ms: number) => {
    for (const room of rooms) Object.assign(room.seen, { changes: 0, where: {} });
    await sleep(ms);
    const [docRoom, ctrlRoom] = rooms.map((room) =>
      room.seen.changes ? `${room.seen.changes} ${JSON.stringify(room.seen.where)}` : "0",
    );
    console.log(`| ${label} | ${ms / 1000} s | ${docRoom} | ${ctrlRoom} |`);
  };
  console.log("| Window | Length | Document room updates | Control room updates |");
  console.log("|---|---|---|---|");
  await idle("watchers only", IDLE_MS); // long enough to hold a 60-second save pass

  browser = await chromium.launch(
    process.env.PLAYWRIGHT_CHROMIUM ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM } : {},
  );
  const page = await browser.newPage();
  await page.goto(`${PAGE}/`);
  // The editor must show the measured file, or no browser is in its room.
  await page
    .locator(".ProseMirror", { hasText: "ordinary text" })
    .first()
    .waitFor({ timeout: 30_000 });
  if (await page.locator('[role="dialog"]').count())
    throw new Error("a dialog is open over the editor; this measures an idle editor");
  await sleep(10_000); // the page's own start-up writes (mode, tab list) are not idle time
  await idle("browser, document open", IDLE_MS);

  let session: string | null = null;
  let id = 0;
  const rpc = async (method: string, params: unknown, notification = false) => {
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
  /** A tool call that must succeed: the body is JSON, or an event stream holding it. */
  const call = async (name: string, args: unknown) => {
    const body = await rpc("tools/call", { name, arguments: args });
    if (/"error"\s*:|"isError"\s*:\s*true/.test(body))
      throw new Error(`${name} failed: ${body.slice(0, 300)}`);
    return body;
  };
  await call("tandem_status", {});
  await sleep(5000); // the session's first calls are not idle time either
  // As a real session polls: each poll passes back the cursor the last one returned.
  let cursor = "start";
  let polls = 0;
  let pollError: unknown = null;
  const sent: Promise<void>[] = [];
  poll = setInterval(() => {
    sent.push(
      call("tandem_checkInbox", { cursor })
        .then((body) => {
          cursor = /\\?"cursor\\?"\s*:\s*\\?"([^"\\]+)/.exec(body)?.[1] ?? cursor;
          polls++;
        })
        .catch((err) => {
          pollError = err;
        }),
    );
  }, POLL_MS);
  await idle(
    `browser + an MCP session polling \`tandem_checkInbox\` every ${POLL_MS / 1000} s`,
    IDLE_MS,
  );
  clearInterval(poll);
  await Promise.race([Promise.all(sent), sleep(15_000)]); // the last poll may still be on its way
  if (pollError) throw pollError;
  if (polls === 0 || polls !== sent.length)
    throw new Error(`${polls} of ${sent.length} poll(s) answered`);
  console.log(
    `\n${polls} of ${sent.length} polls answered; the last cursor was ${cursor === "start" ? "never returned" : "passed back"}.`,
  );

  // Controls: a real change in each room must be counted, or the zeros above mean nothing.
  for (const room of rooms) Object.assign(room.seen, { changes: 0, where: {} });
  await call("tandem_edit", {
    documentId: opened.data.documentId,
    from: 10,
    to: 10,
    newText: "X",
  });
  await sleep(2000);
  // The text itself must have changed: an awareness write alone is not the edit.
  if (!rooms[0].seen.where.default) throw new Error("the document watcher missed a real edit");
  console.log(
    `Control: a one-letter edit was seen as ${rooms[0].seen.changes} document room change(s) ${JSON.stringify(rooms[0].seen.where)}.`,
  );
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
} finally {
  if (poll) clearInterval(poll);
  for (const room of rooms) room.provider.destroy();
  await browser?.close().catch(() => {});
  // The server saves its sessions into appData as it stops: wait for it to be gone,
  // and end it if it is not, so nothing is left holding the perf ports.
  for (const child of [preview, server]) {
    const running = () => child.exitCode === null && child.signalCode === null;
    const gone = new Promise((resolve) => child.once("exit", resolve));
    if (running() && child.kill()) await Promise.race([gone, sleep(10_000)]);
    if (running() && child.kill("SIGKILL")) await Promise.race([gone, sleep(5000)]);
  }
  fs.rmSync(appData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
process.exit(0);
