/**
 * `/api` body limits and their ordering against the gates (#1981, #2304).
 *
 * The bug: the MCP SDK's Express app carries a root `express.json()` (100 kB),
 * and Tandem mounted that app above every `/api` registrar for its Host and
 * Origin checks. body-parser skips a stream already consumed, so every `/api`
 * body was read at 100 kB and every route's own parser was dead. Now there is no
 * global parser: the checks come from `src/server/mcp/sdk-request-gate.ts`, and
 * each POST names one parser from `src/server/mcp/body-parsers.ts`.
 *
 * **Every request that sets a non-default `Host` (or a source address) goes
 * through raw `http.request`, never `fetch`.** `fetch` silently drops a
 * caller-set `Host` header, so a Host-negative case written with it would pass
 * for the wrong reason (it would arrive with the real `127.0.0.1:PORT`).
 *
 * F walks the routes of the running app, so a registration in any shape
 * (a literal path, a new registrar, `app.all`) is seen. It is what fails on a
 * POST that forgets its parser or its gate.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type Server,
} from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { createMcpExpressApp } from "@modelcontextprotocol/express";
import express from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { resetForTesting as resetAnnotationStoreForTesting } from "../../src/server/annotations/store.js";
import { unwatchAll } from "../../src/server/file-watcher.js";
import * as integrationsRoutes from "../../src/server/integrations/api-routes.js";
import {
  apiMiddleware,
  rejectOversizeLicenseBody,
  scratchpadJsonBody,
} from "../../src/server/mcp/api-routes.js";
import {
  licenseBody,
  mcpBody,
  reloadBody,
  smallBody,
  uploadBody,
} from "../../src/server/mcp/body-parsers.js";
import type { Handler } from "../../src/server/mcp/routes/_shared.js";
import { windowCopyBody } from "../../src/server/mcp/routes/window-copy.js";
import { sdkAppOptionsFor, sdkRequestGateFor } from "../../src/server/mcp/sdk-request-gate.js";
import { startMcpServerHttp } from "../../src/server/mcp/server.js";
import * as modelsRoutes from "../../src/server/models/api-routes.js";
import * as acpContract from "../../src/shared/acp/contract.js";
import * as apiPaths from "../../src/shared/api-paths.js";
import * as codexContract from "../../src/shared/codex/contract.js";
import { TAURI_HOSTNAME } from "../../src/shared/constants.js";
import * as integrationsContract from "../../src/shared/integrations/contract.js";
import { ERROR_CODE_BAD_ORIGIN } from "../../src/shared/integrations/contract.js";
import * as modelsContract from "../../src/shared/models/contract.js";
import { allocPort } from "../helpers/alloc-port.js";
import { mutatingRegistrations } from "../helpers/api-route-source.js";

type RawResponse = { status: number; headers: IncomingHttpHeaders; body: string };

type RawOpts = {
  method?: string;
  host: string;
  headers?: Record<string, string>;
  /** Full body, sent with an accurate Content-Length. */
  body?: string;
  /** Sent chunked (no Content-Length), in pieces of this many characters. */
  chunked?: { body: string; size: number };
  /**
   * Declare this Content-Length, write ONE byte, and never send the rest. The
   * promise resolves only if the server answers while the body is incomplete.
   */
  declaredButStalled?: number;
  localAddress?: string;
};

const STALL_ANSWER_MS = 2_000;

function raw(port: number, path: string, opts: RawOpts): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string | number> = {
      Host: opts.host,
      "Content-Type": "application/json",
      ...opts.headers,
    };
    if (opts.body !== undefined) headers["Content-Length"] = Buffer.byteLength(opts.body);
    if (opts.declaredButStalled !== undefined) headers["Content-Length"] = opts.declaredButStalled;
    let timer: NodeJS.Timeout | undefined;
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        method: opts.method ?? "POST",
        headers,
        ...(opts.localAddress ? { localAddress: opts.localAddress } : {}),
      },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => {
          data += c;
        });
        res.on("end", () => {
          if (timer) clearTimeout(timer);
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: data });
          if (opts.declaredButStalled !== undefined) req.destroy();
        });
      },
    );
    req.on("error", (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });
    if (opts.declaredButStalled !== undefined) {
      timer = setTimeout(() => {
        req.destroy();
        reject(new Error(`no answer within ${STALL_ANSWER_MS} ms while the body was incomplete`));
      }, STALL_ANSWER_MS);
      req.write("{");
      return;
    }
    if (opts.chunked) {
      const { body, size } = opts.chunked;
      for (let i = 0; i < body.length; i += size) req.write(body.slice(i, i + size));
      req.end();
      return;
    }
    req.end(opts.body);
  });
}

function expectNoLeak(text: string): void {
  expect(text).not.toContain("node_modules");
  expect(text).not.toContain("<html");
  expect(text).not.toMatch(/\bat \S+:\d+:\d+/);
}

/** Every route a release registers, the launcher's and the shutdown one included. */
function startWithEveryRoute(port: number, clientDir?: string): Promise<Server> {
  const launcher = {
    getSupervisor: () => null,
    unavailableReason: () => null,
    startSupervisor: async () => {},
  } as unknown as Parameters<typeof startMcpServerHttp>[4];
  const shutdown = { requestShutdown: () => {} };
  return startMcpServerHttp(
    port,
    "127.0.0.1",
    undefined,
    undefined,
    launcher,
    undefined,
    shutdown,
    clientDir,
  );
}

// ── A–C: one real server, loopback bind, no token ─────────────────────────────

describe("#1981 — /api bodies are parsed at their route's limit, after the gates", () => {
  let port: number;
  let server: Server;
  let HOST: string;
  let ORIGIN: string;
  let clientDir: string;
  const opened: string[] = [];

  beforeAll(async () => {
    port = await allocPort();
    clientDir = mkdtempSync(join(tmpdir(), "tandem-body-limit-"));
    writeFileSync(join(clientDir, "index.html"), "<p>client</p>");
    server = await startWithEveryRoute(port, clientDir);
    HOST = `127.0.0.1:${port}`;
    ORIGIN = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    for (const documentId of opened) {
      await raw(port, apiPaths.API_CLOSE, { host: HOST, body: JSON.stringify({ documentId }) });
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(clientDir, { recursive: true, force: true });
    unwatchAll();
    resetAnnotationStoreForTesting();
  });

  describe("A — bodies over 100 kB reach their handler (the regression)", () => {
    let uploadedId: string | undefined;

    it("a 300 kB POST /api/upload answers 200 with a documentId", async () => {
      const body = JSON.stringify({ fileName: "big.md", content: `# T\n\n${"a".repeat(300_000)}` });
      expect(body.length).toBeGreaterThan(300_000);
      const res = await raw(port, apiPaths.API_UPLOAD, {
        host: HOST,
        headers: { Origin: ORIGIN },
        body,
      });
      expect(res.status, res.body.slice(0, 200)).toBe(200);
      const parsed = JSON.parse(res.body) as { data: { documentId: string } };
      expect(parsed.data.documentId).toEqual(expect.any(String));
      uploadedId = parsed.data.documentId;
      opened.push(uploadedId);
      expect(res.headers["access-control-allow-origin"]).toBe(ORIGIN);
      expect(res.headers.vary).toBe("Origin");
    });

    it("a ~300 kB POST /api/document/reload is not refused for size", async () => {
      expect(uploadedId).toBeDefined();
      const res = await raw(port, apiPaths.API_DOCUMENT_RELOAD, {
        host: HOST,
        headers: { Origin: ORIGIN },
        body: JSON.stringify({
          documentId: uploadedId,
          markdown: `# R\n\n${"b".repeat(300_000)}`,
          revision: "0".repeat(64),
        }),
      });
      expect(res.status, res.body.slice(0, 200)).not.toBe(413);
      expectNoLeak(res.body);
    });

    it("a ~500 kB POST /api/scratchpad answers 200 (its own 1 MiB parser now runs)", async () => {
      const res = await raw(port, apiPaths.API_SCRATCHPAD, {
        host: HOST,
        headers: { Origin: ORIGIN },
        body: JSON.stringify({ content: `# S\n\n${"c".repeat(500_000)}` }),
      });
      expect(res.status, res.body.slice(0, 200)).toBe(200);
      opened.push((JSON.parse(res.body) as { data: { documentId: string } }).data.documentId);
    });

    it("a POST /api/scratchpad over 1 MiB gets the scratchpad's own 413", async () => {
      const res = await raw(port, apiPaths.API_SCRATCHPAD, {
        host: HOST,
        headers: { Origin: ORIGIN },
        body: JSON.stringify({ content: "d".repeat(1024 * 1024 + 10) }),
      });
      expect(res.status).toBe(413);
      expect(JSON.parse(res.body)).toEqual({
        error: "PAYLOAD_TOO_LARGE",
        message: "Scratchpad content must be no larger than 1 MiB.",
      });
    });
  });

  // A browser on an allowlisted origin sends no JSON POST without this (#2301 E2E).
  describe("A2 — a CORS preflight gets its CORS answer on every POST route", () => {
    it("OPTIONS grants the allowlisted origin", async () => {
      const paths = postRoutes(server).map((route) => route.path);
      expect(paths.length).toBeGreaterThan(40);
      for (const path of paths) {
        const res = await raw(port, path, {
          method: "OPTIONS",
          host: HOST,
          headers: {
            Origin: ORIGIN,
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "content-type",
          },
        });
        expect(res.status, path).toBeLessThan(300);
        expect(res.headers["access-control-allow-origin"], path).toBe(ORIGIN);
        expect(String(res.headers["access-control-allow-methods"]), path).toContain("POST");
      }
    });
  });

  describe("B — ceilings that must not move", () => {
    const OVER_100K = JSON.stringify({ documentId: "x", pad: "e".repeat(200_000) });

    it("a 200 kB POST /api/close (a 'small' row) is 413 JSON", async () => {
      const res = await raw(port, apiPaths.API_CLOSE, { host: HOST, body: OVER_100K });
      expect(res.status).toBe(413);
      expect(res.headers["content-type"]).toMatch(/application\/json/);
      expect(JSON.parse(res.body)).toMatchObject({ error: "PAYLOAD_TOO_LARGE" });
      expectNoLeak(res.body);
    });

    // One each from the registrars that used to lean on the global parser.
    for (const path of [
      integrationsContract.API_INTEGRATIONS_WALKTHROUGH_CONFIRM,
      apiPaths.API_CHANNEL_REPLY,
      apiPaths.API_LAUNCHER_RELAUNCH,
      apiPaths.API_SHUTDOWN,
    ]) {
      it(`a 200 kB POST ${path} is 413 JSON`, async () => {
        const res = await raw(port, path, { host: HOST, body: OVER_100K });
        expect(res.status).toBe(413);
        expect(JSON.parse(res.body)).toMatchObject({ error: "PAYLOAD_TOO_LARGE" });
      });
    }

    it("a 200 kB POST /mcp is a JSON-RPC 413, and a gzipped one a 415", async () => {
      const large = await raw(port, "/mcp", { host: HOST, body: OVER_100K });
      expect(large.status).toBe(413);
      expect(JSON.parse(large.body)).toMatchObject({ jsonrpc: "2.0", error: { code: -32600 } });
      const zipped = await raw(port, "/mcp", {
        host: HOST,
        headers: { "Content-Encoding": "gzip" },
        body: "{}",
      });
      expect(zipped.status).toBe(415);
      expect(JSON.parse(zipped.body)).toMatchObject({ jsonrpc: "2.0" });
    });

    it("a gzipped body is measured inflated, so it cannot pass a route's limit", async () => {
      const zipped = gzipSync(OVER_100K);
      expect(zipped.length).toBeLessThan(10_000);
      const res = await fetch(`http://${HOST}${apiPaths.API_CLOSE}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Content-Encoding": "gzip" },
        body: zipped,
      });
      expect(res.status).toBe(413);
    });

    it("a chunked ~80 kB POST /api/license/activate (no Content-Length) is 413 at 64 KB", async () => {
      const res = await raw(port, apiPaths.API_LICENSE_ACTIVATE, {
        host: HOST,
        chunked: { body: JSON.stringify({ license: "f".repeat(80_000) }), size: 8_192 },
      });
      expect(res.status).toBe(413);
      expect(JSON.parse(res.body)).toMatchObject({ error: "PAYLOAD_TOO_LARGE" });
      expectNoLeak(res.body);
    });
  });

  describe("C — the Host gates answer before any body is read", () => {
    // The body names which check answered; the stall (80 MB declared, one byte
    // sent) is supporting evidence: body-parser holds an error until the stream
    // ends, so an answer while the body is incomplete came from a gate.
    const STALL = 80_000_000;

    it("Host: evil.com on /api/upload → the SDK Host check's 403", async () => {
      const res = await raw(port, apiPaths.API_UPLOAD, {
        host: "evil.com",
        declaredButStalled: STALL,
      });
      expect(res.status).toBe(403);
      expect(JSON.parse(res.body)).toMatchObject({
        error: { message: "Invalid Host: evil.com" },
      });
    });

    it("Host: localhost:PORT on /api/upload → lanAwareApiMiddleware's 403, before the parse", async () => {
      const res = await raw(port, apiPaths.API_UPLOAD, {
        host: `localhost:${port}`,
        declaredButStalled: STALL,
      });
      expect(res.status).toBe(403);
      expect(JSON.parse(res.body)).toMatchObject({ error: "FORBIDDEN" });
    });

    it("a foreign Origin on /api/upload → the SDK Origin check's 403", async () => {
      const res = await raw(port, apiPaths.API_UPLOAD, {
        host: HOST,
        headers: { Origin: "https://evil.com" },
        declaredButStalled: STALL,
      });
      expect(res.status).toBe(403);
      expect(JSON.parse(res.body)).toMatchObject({
        error: { message: "Invalid Origin: evil.com" },
      });
    });

    // The root gate is the only Host and Origin check these have.
    for (const [method, path] of [
      ["GET", "/"],
      ["GET", "/index.html"],
      ["GET", "/no/such/path"],
      ["POST", "/no/such/path"],
      ["OPTIONS", apiPaths.API_UPLOAD],
      ["POST", "/mcp"],
      ["DELETE", "/mcp"],
    ]) {
      it(`${method} ${path} refuses a foreign Host and a foreign Origin`, async () => {
        const host = await raw(port, path, { method, host: "evil.com" });
        expect(host.status).toBe(403);
        expect(host.body).toContain("Invalid Host: evil.com");
        const origin = await raw(port, path, {
          method,
          host: HOST,
          headers: { Origin: "https://evil.com" },
        });
        expect(origin.status).toBe(403);
        expect(origin.body).toContain("Invalid Origin: evil.com");
      });
    }

    it("the client itself is served to a local Host", async () => {
      const res = await raw(port, "/", { method: "GET", host: HOST });
      expect(res.status).toBe(200);
      expect(res.body).toContain("client");
    });

    // The gate and the parser sit on the route itself, so a spelling Express
    // routes there cannot reach one without the other.
    for (const path of [modelsContract.API_MODELS, apiPaths.API_LICENSE_ACTIVATE]) {
      for (const spelling of [path, `${path}/`, path.toUpperCase()]) {
        it(`${spelling} from another local page is refused before its body is read`, async () => {
          const res = await raw(port, spelling, {
            host: HOST,
            headers: { Origin: "http://127.0.0.1:1" },
            declaredButStalled: STALL,
          });
          expect(res.status).toBe(403);
          expect(JSON.parse(res.body)).toMatchObject({ code: "OWN_WINDOW_ONLY" });
        });
      }
    }

    // The Windows desktop window's origin. SDK v2's default list is localhost
    // names only, and its check is in front of all of /api (#1505).
    for (const origin of [`http://${TAURI_HOSTNAME}`, "tauri://localhost"]) {
      it(`Origin ${origin} gets past the SDK check, and is granted CORS`, async () => {
        const res = await raw(port, apiPaths.API_CLOSE, {
          host: HOST,
          headers: { Origin: origin },
          body: "{}",
        });
        expect(res.status).toBe(400);
        expect(res.headers["access-control-allow-origin"]).toBe(origin);
      });
    }

    for (const path of ["/api/models/secrets/%zz", "/api/integrations/secrets/%zz"]) {
      it(`${path} with Host: evil.com → the SDK 403, never a param-decode 400`, async () => {
        const res = await raw(port, path, { host: "evil.com", body: "{}" });
        expect(res.status).toBe(403);
        expect(res.body).toContain("Invalid Host: evil.com");
      });

      it(`${path} with an allowed Host → 400 JSON, leaking nothing (as before #1981)`, async () => {
        const res = await raw(port, path, { host: HOST, body: "{}" });
        expect(res.status).toBe(400);
        expect(res.headers["content-type"]).toMatch(/application\/json/);
        expectNoLeak(res.body);
      });
    }

    it("malformed JSON to /api/upload → 400 BAD_REQUEST JSON, no stack, no path", async () => {
      const res = await raw(port, apiPaths.API_UPLOAD, { host: HOST, body: '{"broken":' });
      expect(res.status).toBe(400);
      expect(JSON.parse(res.body)).toMatchObject({ error: "BAD_REQUEST" });
      expectNoLeak(res.body);
    });
  });
});

// ── D: auth and loopback still answer first (Linux: needs 127.0.0.2) ─────────

describe.skipIf(process.platform !== "linux")(
  "#1981 D — auth and enforceLoopbackMutation answer before any body is read (Linux only — needs a bindable 127.0.0.2 source address)",
  () => {
    // A non-loopback peer never gets a 70 MB body read on its behalf.
    const TOKEN = "test-token-1981-body-order";
    let port: number;
    let server: Server;

    beforeAll(async () => {
      port = await allocPort();
      server = await startMcpServerHttp(port, "127.0.0.1", TOKEN, "192.168.1.50");
    });

    afterAll(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it("no Authorization → 401 while the 80 MB body is still incomplete", async () => {
      const res = await raw(port, apiPaths.API_UPLOAD, {
        host: `127.0.0.1:${port}`,
        declaredButStalled: 80_000_000,
        localAddress: "127.0.0.2",
      });
      expect(res.status).toBe(401);
    });

    it("valid bearer → enforceLoopbackMutation's 403 BAD_ORIGIN while the body is incomplete", async () => {
      const res = await raw(port, apiPaths.API_UPLOAD, {
        host: `127.0.0.1:${port}`,
        headers: { Authorization: `Bearer ${TOKEN}` },
        declaredButStalled: 80_000_000,
        localAddress: "127.0.0.2",
      });
      expect(res.status).toBe(403);
      expect(JSON.parse(res.body)).toMatchObject({ code: ERROR_CODE_BAD_ORIGIN });
    });
  },
);

// ── E: the copied Host and Origin checks answer exactly as the SDK's ─────────

describe("#1981 E — sdkRequestGateFor matches createMcpExpressApp's Host and Origin checks", () => {
  type Config = Parameters<typeof sdkRequestGateFor>[0];

  // The parity rows give the SDK and the copy the same list, so they can't see
  // a list that lost a local name. IPv6 must keep its brackets to match a Host.
  it("a non-loopback bind still accepts every local Host name", () => {
    expect(sdkAppOptionsFor("0.0.0.0", "192.168.1.50").allowedHosts?.slice().sort()).toEqual(
      ["127.0.0.1", "192.168.1.50", "[::1]", "localhost", TAURI_HOSTNAME].sort(),
    );
    // An IPv6 one too: the SDK compares it with its brackets on.
    const v6 = sdkAppOptionsFor("::", "fe80::1");
    expect(v6.allowedHosts).toContain("[fe80::1]");
    expect(v6.allowedOrigins).toContain("[fe80::1]");
  });

  const CONFIGS: Config[] = [
    // The shipped shape: the options server.ts really uses.
    sdkAppOptionsFor("127.0.0.1"),
    { host: "127.0.0.1" },
    { host: "localhost" },
    { host: "::1" },
    sdkAppOptionsFor("0.0.0.0", "192.168.1.50"),
    { host: "0.0.0.0" },
    { host: "::" },
    // Unreachable in production while LAN_BIND_ENABLED is false; parity only.
    { host: "192.168.1.5" },
  ];
  const HOSTS = [
    "127.0.0.1:1",
    "localhost:1",
    "[::1]:1",
    "evil.com",
    TAURI_HOSTNAME,
    "192.168.1.50:1",
    "not a host[",
  ];
  const ORIGINS = [
    undefined,
    "null",
    "http://127.0.0.1:5173",
    `http://${TAURI_HOSTNAME}`,
    `https://${TAURI_HOSTNAME}`,
    "tauri://localhost",
    `http://${TAURI_HOSTNAME}.evil.com`,
    "https://evil.com",
    "not an origin",
  ];

  async function listen(app: ReturnType<typeof express>): Promise<{ port: number; srv: Server }> {
    const srv = createHttpServer(app as unknown as Parameters<typeof createHttpServer>[0]);
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    return { port: (srv.address() as { port: number }).port, srv };
  }

  /** `POST /x HTTP/1.0` with no Host line at all — `http.request` always adds one. */
  function noHostRequest(port: number): Promise<string> {
    return new Promise((resolve, reject) => {
      const sock = connect(port, "127.0.0.1", () => {
        sock.write("POST /x HTTP/1.0\r\nContent-Length: 0\r\n\r\n");
      });
      let data = "";
      sock.setEncoding("utf8");
      sock.on("data", (c: string) => {
        data += c;
      });
      sock.on("end", () => resolve(data));
      sock.on("error", reject);
    });
  }

  /** Status line + body, without headers that legitimately vary (Date, ETag). */
  function statusAndBody(rawResponse: string): string {
    const [head, ...rest] = rawResponse.split("\r\n\r\n");
    return `${head.split("\r\n")[0]}\n${rest.join("\r\n\r\n")}`;
  }

  for (const cfg of CONFIGS) {
    it(`host=${cfg.host}${cfg.allowedHosts ? " + allowedHosts" : ""}${cfg.allowedOrigins ? " + allowedOrigins" : ""}`, async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const sdk = createMcpExpressApp(cfg) as unknown as ReturnType<typeof express>;
        sdk.post("/x", (_req: unknown, res: { status(n: number): { json(b: unknown): void } }) =>
          res.status(200).json({ ok: true }),
        );
        const copy = express();
        copy.use(sdkRequestGateFor(cfg));
        copy.post("/x", (_req: unknown, res: { status(n: number): { json(b: unknown): void } }) =>
          res.status(200).json({ ok: true }),
        );
        const a = await listen(sdk);
        const b = await listen(copy);
        try {
          const cases = [
            ...HOSTS.map((host) => ({ host, origin: undefined as string | undefined })),
            ...ORIGINS.map((origin) => ({ host: "127.0.0.1:1", origin })),
            // Both refused: the answer says which check ran first.
            { host: "evil.com", origin: "https://evil.com" },
          ];
          for (const { host, origin } of cases) {
            const opts: RawOpts = { host, body: "{}", headers: origin ? { Origin: origin } : {} };
            const ra = await raw(a.port, "/x", opts);
            const rb = await raw(b.port, "/x", opts);
            expect({ host, origin, status: rb.status, body: rb.body }).toEqual({
              host,
              origin,
              status: ra.status,
              body: ra.body,
            });
          }
          expect(statusAndBody(await noHostRequest(b.port))).toBe(
            statusAndBody(await noHostRequest(a.port)),
          );
        } finally {
          a.srv.close();
          b.srv.close();
        }
      } finally {
        warn.mockRestore();
      }
    });
  }
});

// ── F: every POST route, as the running app holds it ─────────────────────────

type Layer = {
  handle: { name: string; stack?: unknown };
  route?: { path: string; methods: Record<string, boolean>; stack: Layer[] };
};

function layersOf(server: Server): Layer[] {
  const app = server.listeners("request")[0] as unknown as { router: { stack: Layer[] } };
  return app.router.stack;
}

/** Every `/api` route the app answers POST on, with its handlers in order. */
function postRoutes(server: Server): Array<{ path: string; handlers: unknown[] }> {
  return layersOf(server).flatMap(({ route }) =>
    route?.path.startsWith("/api/") && (route.methods.post || route.methods._all)
      ? [{ path: route.path, handlers: route.stack.map((l) => l.handle) }]
      : [],
  );
}

describe("#2304 F — every /api POST names one body parser, after its gates", () => {
  let port: number;
  let server: Server;
  let clientDir: string;

  beforeAll(async () => {
    // "Every route" includes the ownership route, mounted only with ownership on.
    vi.stubEnv("TANDEM_OWNERSHIP", "1");
    port = await allocPort();
    clientDir = mkdtempSync(join(tmpdir(), "tandem-routes-"));
    server = await startWithEveryRoute(port, clientDir);
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(clientDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  const PARSERS = new Set<unknown>([
    uploadBody,
    reloadBody,
    licenseBody,
    smallBody,
    mcpBody,
    scratchpadJsonBody,
    windowCopyBody,
  ]);
  /** Not the 100 kB default. A new entry is a decision about what a caller may make Tandem hold. */
  const OWN_LIMIT = new Map<string, unknown>([
    [apiPaths.API_UPLOAD, uploadBody],
    [apiPaths.API_DOCUMENT_RELOAD, reloadBody],
    [apiPaths.API_PMD_SOURCE, reloadBody],
    [apiPaths.API_PMD_SOURCE_CHECK, reloadBody],
    [apiPaths.API_SCRATCHPAD, scratchpadJsonBody],
    [apiPaths.API_WINDOW_COPY, windowCopyBody],
    [apiPaths.API_LICENSE_ACTIVATE, licenseBody],
  ]);
  it("each has exactly one parser, last before its handler and with the expected limit", () => {
    const routes = postRoutes(server);
    for (const { path, handlers } of routes) {
      expect(handlers.filter((h) => PARSERS.has(h)).length, `${path}: body parsers`).toBe(1);
      expect(handlers.at(-2), `${path}: its parser`).toBe(OWN_LIMIT.get(path) ?? smallBody);
      // The Host and CORS check, always ahead of the parser.
      expect(handlers.includes(apiMiddleware), `${path}: apiMiddleware`).toBe(true);
    }
    for (const path of OWN_LIMIT.keys()) expect(routes.map((x) => x.path)).toContain(path);
  });

  it("a declared oversize licence is refused before the 64 KB parse", () => {
    const activate = postRoutes(server).find((x) => x.path === apiPaths.API_LICENSE_ACTIVATE);
    expect(activate?.handlers.at(-3)).toBe(rejectOversizeLicenseBody);
  });

  describe("a route only Tandem's own window may write", () => {
    // Known members, so a change in how the refusal is written can't empty the list below.
    const OWN_WINDOW = [
      "/api/models",
      "/api/license/",
      "/api/acp/",
      apiPaths.API_DOCUMENT_MAKE_EDITABLE,
      apiPaths.API_DOCUMENT_FIND_NOTE,
      apiPaths.API_DOCUMENT_PICTURES,
      apiPaths.API_DOCUMENT_PICTURE,
      apiPaths.API_PMD_COMMENTS,
      apiPaths.API_PMD_COPY,
      apiPaths.API_PMD_COPY_SAVE,
      apiPaths.API_PMD_COPY_TEXT,
      apiPaths.API_PMD_COPY_OPEN,
      apiPaths.API_PMD_SOURCE,
      apiPaths.API_PMD_SOURCE_CHECK,
      codexContract.API_CODEX_WAKE,
    ];
    // Any route with the refusal in one of its handlers, so a new one that has
    // it only in front of the parser, or only behind it, fails below.
    const refusesOthers = (h: unknown) => /refuse\w*NotOwnWindow/.test(String(h));
    const headers = { Origin: "http://127.0.0.1:1" };
    const ownWindowRoutes = () => {
      const routes = postRoutes(server).filter(
        ({ path, handlers }) =>
          OWN_WINDOW.some((prefix) => path.startsWith(prefix)) || handlers.some(refusesOthers),
      );
      for (const prefix of OWN_WINDOW) {
        expect(routes.some(({ path }) => path.startsWith(prefix))).toBe(true);
      }
      return routes;
    };

    it("refuses another local page before the body is read", async () => {
      for (const { path } of ownWindowRoutes()) {
        const res = await raw(port, path.replace(/:\w+/g, "x"), {
          host: `127.0.0.1:${port}`,
          headers,
          declaredButStalled: 80_000_000,
        });
        expect(res.status, path).toBe(403);
        expect(JSON.parse(res.body), path).toMatchObject({ code: "OWN_WINDOW_ONLY" });
      }
    });

    // docs/security.md relies on both: this is what is left if a registration
    // ever loses its gate.
    it("refuses it again in the handler, with no gate in front", async () => {
      const app = express();
      for (const { path, handlers } of ownWindowRoutes()) {
        app.post(path, smallBody, handlers.at(-1) as Handler);
      }
      const barePort = await allocPort();
      const bare = app.listen(barePort, "127.0.0.1");
      try {
        for (const { path } of ownWindowRoutes()) {
          const res = await raw(barePort, path.replace(/:\w+/g, "x"), {
            host: `127.0.0.1:${barePort}`,
            headers,
            body: "{}",
          });
          expect(res.status, path).toBe(403);
          expect(JSON.parse(res.body), path).toMatchObject({ code: "OWN_WINDOW_ONLY" });
        }
      } finally {
        await new Promise<void>((resolve) => bare.close(() => resolve()));
      }
    });
  });

  // The licence table and the other source-reading suites work from
  // `mutatingRegistrations()`, which sees `app.post(API_X, …)` and nothing else.
  it("the app holds no mutating /api route the source scan cannot see", () => {
    const VALUES = new Map<string, string>();
    for (const mod of [
      apiPaths,
      acpContract,
      codexContract,
      integrationsContract,
      modelsContract,
      integrationsRoutes,
      modelsRoutes,
    ]) {
      for (const [name, value] of Object.entries(mod)) {
        if (name.startsWith("API_") && typeof value === "string") VALUES.set(name, value);
      }
    }
    const scanned = mutatingRegistrations().map((reg) => {
      const path = VALUES.get(reg.constant);
      expect(path, `${reg.file} ${reg.constant}: path constant not resolvable`).toBeDefined();
      return `${reg.method} ${path}`;
    });
    const held = layersOf(server).flatMap(({ route }) =>
      route?.path.startsWith("/api")
        ? Object.keys(route.methods)
            .filter((m) => !["get", "head", "options"].includes(m))
            .map((m) => `${m} ${route.path}`)
        : [],
    );
    expect(held.sort()).toEqual(scanned.sort());
  });

  it("there is one root gate, above /mcp, every /api route and the client, and no root parser", () => {
    const layers = layersOf(server);
    // Two routers and no more: the gate, then /mcp. A third, or a mounted app
    // (`createMcpExpressApp` makes one, with a parser), would hide its routes
    // from the tests above.
    const routers = layers.flatMap((l, i) => (Array.isArray(l.handle.stack) ? [i] : []));
    expect(routers).toHaveLength(2);
    expect(layers.filter((l) => l.handle.name === "mounted_app")).toEqual([]);
    const [gate, mcp] = routers;
    expect(mcp).toBe(gate + 1);
    const above = layers.slice(0, gate).flatMap((l) => (l.route ? [l.route.path] : []));
    expect(above).toEqual([
      apiPaths.API_HEALTH,
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/oauth-protected-resource",
    ]);
    expect(layers.findIndex((l) => l.handle.name === "serveStatic")).toBeGreaterThan(mcp);
    const mcpLayers = layers[mcp].handle.stack as Layer[];
    expect(mcpLayers[0].handle).toBe(mcpBody);
    expect(mcpLayers.slice(1).map((l) => l.route?.path)).toEqual(["/mcp", "/mcp", "/mcp"]);
    expect(layers.filter((l) => l.handle.name === "jsonParser")).toEqual([]);
  });
});
