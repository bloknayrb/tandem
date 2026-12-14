/**
 * Integration tests for GET /api/info.
 *
 * Spins up a real `startMcpServerHttp` instance so the full Express middleware
 * stack (DNS-rebinding, auth, route) is exercised as deployed.
 *
 * All requests are sent from 127.0.0.1 (loopback), so auth middleware bypasses
 * token validation — the route itself is what we're testing here.
 *
 * DNS-rebinding tests use Node's `http.request` (not `fetch`) so we can inject
 * a custom Host header — the Fetch API forbids overriding Host for security.
 *
 * Unit tests for the non-loopback and ENOENT branches use `makeInfoHandler`
 * directly with a mock Express request, mirroring the pattern in
 * server-security-invariants.test.ts (Invariant 7).
 */

import fs from "node:fs";
import { request as httpRequest, type IncomingMessage, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeInfoHandler } from "../../src/server/mcp/routes/info.js";
import { startMcpServerHttp } from "../../src/server/mcp/server.js";
import { allocPort } from "../helpers/alloc-port.js";

// ── Helpers ───────────────────────────────────────────────────────────────────

function closeServer(s: Server): Promise<void> {
  return new Promise<void>((resolve) => {
    s.close((err) => {
      if (err && (err as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") {
        console.error("server close error:", err);
      }
      resolve();
    });
  });
}

/** Send an HTTP GET request using Node's http module (supports custom Host headers). */
function rawGet(p: number, path: string, host: string): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { hostname: "127.0.0.1", port: p, path, method: "GET", headers: { Host: host } },
      (res: IncomingMessage) => {
        let data = "";
        res.on("data", (chunk: string) => {
          data += chunk;
        });
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode ?? 0, body: JSON.parse(data) });
          } catch {
            resolve({ status: res.statusCode ?? 0, body: data });
          }
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

// ── Test lifecycle ────────────────────────────────────────────────────────────

let httpServer: Server;
let port: number;

beforeEach(async () => {
  port = await allocPort();
  httpServer = await startMcpServerHttp(port, "127.0.0.1");
});

afterEach(async () => {
  await closeServer(httpServer);
});

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("GET /api/info — loopback (full response)", () => {
  it("returns 200 with all expected public fields", async () => {
    const { status, body } = await rawGet(port, "/api/info", `127.0.0.1:${port}`);
    const b = body as Record<string, unknown>;

    expect(status).toBe(200);

    // Public fields always present
    expect(typeof b.version).toBe("string");
    expect(b.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(b.transport).toBe("http");
    expect(typeof b.mcpSdkVersion).toBe("string");

    // toolCount: number or null (null only on SDK private-field shape drift)
    expect(b.toolCount === null || typeof b.toolCount === "number").toBe(true);
    // Tools ARE registered unconditionally in createMcpServer(), so count > 0
    expect(b.toolCount).toBeGreaterThan(0);
  });

  it("returns sensitive fields (storagePath, tokenRotatedAt) for loopback callers", async () => {
    const { status, body } = await rawGet(port, "/api/info", `127.0.0.1:${port}`);
    const b = body as Record<string, unknown>;

    expect(status).toBe(200);

    // Loopback-only sensitive fields must be present
    expect("storagePath" in b).toBe(true);
    expect(typeof b.storagePath).toBe("string");
    // storagePath ends in /sessions or \sessions (cross-platform)
    expect(String(b.storagePath)).toMatch(/sessions$/);

    expect("tokenRotatedAt" in b).toBe(true);
    // tokenRotatedAt is null (token file absent) or a number (mtime in ms)
    expect(b.tokenRotatedAt === null || typeof b.tokenRotatedAt === "number").toBe(true);
  });
});

describe("GET /api/diagnostics — live-server wiring smoke", () => {
  // The route's behavior is unit-tested in diagnostics-route.test.ts against
  // the handler directly; what nothing else proves is that the deps actually
  // thread through startMcpServerHttp → registerApiRoutes and the route is
  // MOUNTED. This runs the real runDoctor (self-probes are timeout-bounded;
  // the mcp probe hits this very test server's live port).
  it("is mounted and returns the filtered report shape for loopback callers", async () => {
    const { status, body } = await rawGet(port, "/api/diagnostics", `127.0.0.1:${port}`);
    const b = body as Record<string, unknown>;

    expect(status).toBe(200);
    expect(typeof b.version).toBe("string");
    expect(b.transport).toBe("http");
    expect(typeof b.nodeVersion).toBe("string");

    const report = b.report as { results: Array<{ check: string }> };
    expect(Array.isArray(report.results)).toBe(true);
    // Dev-repo-only checks must be filtered even though this IS a dev repo
    // (where they would pass — filtering is unconditional, not status-based).
    const checks = report.results.map((r) => r.check);
    expect(checks).not.toContain("node-modules");
    expect(checks).not.toContain("mcp-json");
    expect(checks).toContain("node-version");
  });
});

describe("GET /api/info — DNS rebinding protection", () => {
  it("returns 403 when Host header is not localhost", async () => {
    // rawGet uses http.request so the custom Host header is actually sent.
    // Node fetch() forbids overriding Host, making it unsuitable for this test.
    //
    // Note: The 403 may come from either:
    // (a) our apiMiddleware (returns { error: "FORBIDDEN" }), or
    // (b) the MCP SDK's localhostHostValidation middleware (returns a JSON-RPC error).
    // Both reject the request — the important invariant is the 403 status.
    const { status } = await rawGet(port, "/api/info", "evil.example.com");

    expect(status).toBe(403);
  });
});

describe("GET /api/info — public shape contract", () => {
  it("always returns version, toolCount, mcpSdkVersion, transport regardless of host", async () => {
    const { status, body } = await rawGet(port, "/api/info", `127.0.0.1:${port}`);
    const b = body as Record<string, unknown>;

    expect(status).toBe(200);
    expect("version" in b).toBe(true);
    expect("toolCount" in b).toBe(true);
    expect("mcpSdkVersion" in b).toBe(true);
    expect("transport" in b).toBe(true);
    expect(b.transport).toBe("http");
  });

  it("includes changelogPath when CHANGELOG.md exists in the repo root", async () => {
    // The integration server resolves CHANGELOG.md relative to server.ts at startup.
    // CHANGELOG.md is present in this repo root, so the field must appear in the response.
    // The unit test suite covers the absent-file case via makeInfoHandler({ changelogPath: undefined }).
    const { status, body } = await rawGet(port, "/api/info", `127.0.0.1:${port}`);
    const b = body as Record<string, unknown>;

    expect(status).toBe(200);
    expect("changelogPath" in b).toBe(true);
    expect(typeof b.changelogPath).toBe("string");
    expect(String(b.changelogPath)).toMatch(/CHANGELOG\.md$/);
  });

  it("includes licensePath resolved to the repo's bare LICENSE in a dev tree", async () => {
    // The dev checkout has no LICENSE.txt (that name exists only inside the
    // desktop bundle), so the wired server must fall back to LICENSE.
    const { status, body } = await rawGet(port, "/api/info", `127.0.0.1:${port}`);
    const b = body as Record<string, unknown>;

    expect(status).toBe(200);
    expect(typeof b.licensePath).toBe("string");
    expect(String(b.licensePath)).toMatch(/[\\/]LICENSE$/);
  });
});

// ── Unit tests for handler branches not reachable via loopback integration ────
//
// The integration suite above always connects from 127.0.0.1, so the
// `if (loopback)` false-branch and the ENOENT stat() path have zero coverage
// there. These unit tests drive `makeInfoHandler` directly with mock Express
// objects, following the pattern in server-security-invariants.test.ts §7.

/** Minimal mock of an Express Response that captures the json() argument. */
function makeMockRes(): {
  json: (body: Record<string, unknown>) => void;
  _body: Record<string, unknown> | null;
} {
  const mock = {
    _body: null as Record<string, unknown> | null,
    json(body: Record<string, unknown>) {
      mock._body = body;
    },
  };
  return mock;
}

/** Build a minimal Express-like Request with the given remoteAddress. */
function makeMockReq(remoteAddress: string): { socket: { remoteAddress: string } } {
  return { socket: { remoteAddress } };
}

const BASE_DEPS = {
  version: "0.0.0-test",
  toolCount: 1,
  mcpSdkVersion: "0.0.0",
  storagePath: "/tmp/sessions",
  getTokenFilePath: () => `/tmp/token-file-${Date.now()}`,
  // #1946: the token file is this server's token source on the npm arm, which
  // is what every pre-existing spec below exercises. Required dep — a new
  // construction site fails `typecheck:tests` rather than silently failing open.
  tokenFileIsAuthoritative: () => true,
  changelogPath: "/tmp/CHANGELOG.md",
  getGenerationId: () => "gen-test",
};

describe("GET /api/info — non-loopback branch (unit)", () => {
  it("omits storagePath and tokenRotatedAt when caller is not loopback", async () => {
    // Simulate a non-loopback caller (e.g. another machine on the LAN).
    // The handler must not expose sensitive fields to remote callers.
    const handler = makeInfoHandler(BASE_DEPS);
    const req = makeMockReq("192.168.1.100");
    const res = makeMockRes();

    // Handler signature: (req, res, next) — next is not called in this path.
    await (handler as (req: unknown, res: unknown, next: unknown) => Promise<void>)(
      req,
      res,
      () => {},
    );

    const body = res._body as Record<string, unknown>;
    expect(body).not.toBeNull();
    // Public fields must still be present
    expect(body.version).toBe("0.0.0-test");
    expect(body.transport).toBe("http");
    // Sensitive fields must be absent — generationId included: it's the
    // Hocuspocus auth token clients pin, scoped loopback-only to match its
    // consumer's reach (Hocuspocus binds 127.0.0.1).
    expect("storagePath" in body).toBe(false);
    expect("tokenRotatedAt" in body).toBe(false);
    expect("generationId" in body).toBe(false);
  });

  it("gates storagePath and generationId TOGETHER, for both caller kinds", async () => {
    // A client-side invariant enforced here because only this file can see it.
    // The browser derives its scratchpad install id from `storagePath` (#1387),
    // but only reaches that code once `generationId` has bootstrapped it. They
    // share one `if (loopback)` block today, which is what makes the client's
    // fail-closed branch unreachable in production.
    //
    // Split them and the failure is silent and total: scratchpad crash recovery
    // stops (restore is one-shot and never retries) AND the unsaved-content
    // warning goes with it, with no error and no other failing test. The
    // assertions above pin each field independently, which cannot catch that.
    const handler = makeInfoHandler(BASE_DEPS);
    for (const peer of ["127.0.0.1", "192.168.1.50"]) {
      const res = makeMockRes();
      await (handler as (req: unknown, res: unknown, next: unknown) => Promise<void>)(
        makeMockReq(peer),
        res,
        () => {},
      );
      const b = res._body as Record<string, unknown>;
      expect("storagePath" in b, `mismatched gating for peer ${peer}`).toBe("generationId" in b);
    }
  });
});

describe("GET /api/info — generationId field (unit)", () => {
  it("includes the generation id for loopback callers", async () => {
    const handler = makeInfoHandler(BASE_DEPS);
    const req = makeMockReq("127.0.0.1");
    const res = makeMockRes();

    await (handler as (req: unknown, res: unknown, next: unknown) => Promise<void>)(
      req,
      res,
      () => {},
    );

    const body = res._body as Record<string, unknown>;
    expect(body.generationId).toBe("gen-test");
  });

  it("returns null before writeGenerationId() has run (dep absent)", async () => {
    const handler = makeInfoHandler({ ...BASE_DEPS, getGenerationId: undefined });
    const req = makeMockReq("127.0.0.1");
    const res = makeMockRes();

    await (handler as (req: unknown, res: unknown, next: unknown) => Promise<void>)(
      req,
      res,
      () => {},
    );

    const body = res._body as Record<string, unknown>;
    expect("generationId" in body).toBe(true);
    expect(body.generationId).toBeNull();
  });
});

describe("GET /api/info — ENOENT token stat branch (unit)", () => {
  it("returns tokenRotatedAt === null when the token file does not exist", async () => {
    // Use a path that is guaranteed not to exist. The handler catches ENOENT
    // and falls back to null without logging an error.
    const missingPath = `/tmp/tandem-test-no-such-token-${Date.now()}`;
    const handler = makeInfoHandler({
      ...BASE_DEPS,
      getTokenFilePath: () => missingPath,
    });
    const req = makeMockReq("127.0.0.1");
    const res = makeMockRes();

    await (handler as (req: unknown, res: unknown, next: unknown) => Promise<void>)(
      req,
      res,
      () => {},
    );

    const body = res._body as Record<string, unknown>;
    expect(body).not.toBeNull();
    // loopback → sensitive fields present
    expect("storagePath" in body).toBe(true);
    expect("tokenRotatedAt" in body).toBe(true);
    // ENOENT path → null (not a number)
    expect(body.tokenRotatedAt).toBeNull();
  });
});

describe("GET /api/info — changelogPath field (unit)", () => {
  it("includes changelogPath in response when dep is set", async () => {
    const handler = makeInfoHandler(BASE_DEPS);
    const req = makeMockReq("127.0.0.1");
    const res = makeMockRes();

    await (handler as (req: unknown, res: unknown, next: unknown) => Promise<void>)(
      req,
      res,
      () => {},
    );

    const body = res._body as Record<string, unknown>;
    expect(body).not.toBeNull();
    // changelogPath is a public field — present for all callers when dep is set
    expect("changelogPath" in body).toBe(true);
    expect(body.changelogPath).toBe("/tmp/CHANGELOG.md");
  });

  it("omits changelogPath from response when dep is undefined", async () => {
    const handler = makeInfoHandler({ ...BASE_DEPS, changelogPath: undefined });
    const req = makeMockReq("127.0.0.1");
    const res = makeMockRes();

    await (handler as (req: unknown, res: unknown, next: unknown) => Promise<void>)(
      req,
      res,
      () => {},
    );

    const body = res._body as Record<string, unknown>;
    expect(body).not.toBeNull();
    expect("changelogPath" in body).toBe(false);
  });

  it("includes changelogPath for non-loopback callers (not a sensitive field)", async () => {
    const handler = makeInfoHandler(BASE_DEPS);
    const req = makeMockReq("192.168.1.100");
    const res = makeMockRes();

    await (handler as (req: unknown, res: unknown, next: unknown) => Promise<void>)(
      req,
      res,
      () => {},
    );

    const body = res._body as Record<string, unknown>;
    expect(body).not.toBeNull();
    // changelogPath is public — should appear even for non-loopback callers
    expect("changelogPath" in body).toBe(true);
    expect(body.changelogPath).toBe("/tmp/CHANGELOG.md");
    // Sensitive fields still absent
    expect("storagePath" in body).toBe(false);
    expect("tokenRotatedAt" in body).toBe(false);
  });
});

describe("GET /api/info — welcomePath field (unit)", () => {
  // welcomePath (WS-E) feeds the "Replay tutorial" affordance; same public,
  // present-only-when-resolved contract as changelogPath/workflowsPath.
  it("includes welcomePath in response when dep is set", async () => {
    const handler = makeInfoHandler({ ...BASE_DEPS, welcomePath: "/tmp/sample/welcome.md" });
    const req = makeMockReq("127.0.0.1");
    const res = makeMockRes();

    await (handler as (req: unknown, res: unknown, next: unknown) => Promise<void>)(
      req,
      res,
      () => {},
    );

    const body = res._body as Record<string, unknown>;
    expect("welcomePath" in body).toBe(true);
    expect(body.welcomePath).toBe("/tmp/sample/welcome.md");
  });

  it("omits welcomePath when the dep is undefined (stripped build)", async () => {
    const handler = makeInfoHandler(BASE_DEPS); // no welcomePath
    const req = makeMockReq("127.0.0.1");
    const res = makeMockRes();

    await (handler as (req: unknown, res: unknown, next: unknown) => Promise<void>)(
      req,
      res,
      () => {},
    );

    const body = res._body as Record<string, unknown>;
    expect("welcomePath" in body).toBe(false);
  });

  it("reads a getter dep per request, so the file's presence is never frozen at boot", async () => {
    let present: string | undefined;
    const handler = makeInfoHandler({ ...BASE_DEPS, welcomePath: () => present });
    const call = async () => {
      const res = makeMockRes();
      await (handler as (req: unknown, res: unknown, next: unknown) => Promise<void>)(
        makeMockReq("127.0.0.1"),
        res,
        () => {},
      );
      return res._body as Record<string, unknown>;
    };

    expect("welcomePath" in (await call())).toBe(false);
    present = "/tmp/sample/welcome.md";
    expect((await call()).welcomePath).toBe("/tmp/sample/welcome.md");
    present = undefined;
    expect("welcomePath" in (await call())).toBe(false);
  });

  it("includes welcomePath for non-loopback callers (not sensitive)", async () => {
    const handler = makeInfoHandler({ ...BASE_DEPS, welcomePath: "/tmp/sample/welcome.md" });
    const req = makeMockReq("192.168.1.100");
    const res = makeMockRes();

    await (handler as (req: unknown, res: unknown, next: unknown) => Promise<void>)(
      req,
      res,
      () => {},
    );

    const body = res._body as Record<string, unknown>;
    expect("welcomePath" in body).toBe(true);
    expect(body.welcomePath).toBe("/tmp/sample/welcome.md");
    expect("storagePath" in body).toBe(false);
  });
});

describe("GET /api/info — licensePath field (unit)", () => {
  // licensePath feeds Settings' "View license" button (the LICENSE must be
  // displayable on every copy). Same public, present-only-when-resolved
  // contract as changelogPath, including for non-loopback callers (see the
  // #1294 note in routes/info.ts for why it is sent unscrubbed).
  const invoke = async (deps: Parameters<typeof makeInfoHandler>[0], remote: string) => {
    const handler = makeInfoHandler(deps);
    const res = makeMockRes();
    await (handler as (req: unknown, res: unknown, next: unknown) => Promise<void>)(
      makeMockReq(remote),
      res,
      () => {},
    );
    return res._body as Record<string, unknown>;
  };

  it("includes licensePath when the dep is set, for loopback and non-loopback callers", async () => {
    const deps = { ...BASE_DEPS, licensePath: "/opt/tandem/LICENSE.txt" };
    expect((await invoke(deps, "127.0.0.1")).licensePath).toBe("/opt/tandem/LICENSE.txt");
    const remote = await invoke(deps, "192.168.1.100");
    expect(remote.licensePath).toBe("/opt/tandem/LICENSE.txt");
    expect("storagePath" in remote).toBe(false);
  });

  it("omits licensePath when the dep is undefined", async () => {
    expect("licensePath" in (await invoke(BASE_DEPS, "127.0.0.1"))).toBe(false);
  });
});

/**
 * #1946 — `tokenRotatedAt` describes a file, so it may only be reported when
 * that file is this server's token source. On a desktop install the token
 * arrives via `TANDEM_AUTH_TOKEN` from the OS keychain and the file has no
 * reader: the field then claimed "not yet created" about a live token, or
 * showed a co-installed npm build's rotation time.
 */
describe("GET /api/info — tokenRotatedAt honours the token source (#1946)", () => {
  const invoke = async (deps: Parameters<typeof makeInfoHandler>[0]) => {
    const handler = makeInfoHandler(deps);
    const res = makeMockRes();
    await (handler as (req: unknown, res: unknown, next: unknown) => Promise<void>)(
      makeMockReq("127.0.0.1"),
      res,
      () => {},
    );
    return res._body as Record<string, unknown>;
  };

  it("omits the field for a loopback caller when the token file is not authoritative", async () => {
    const body = await invoke({ ...BASE_DEPS, tokenFileIsAuthoritative: () => false });
    expect("tokenRotatedAt" in body).toBe(false);
    // Paired on purpose: this kills a fix that narrows the whole loopback block.
    expect("storagePath" in body).toBe(true);
    expect("generationId" in body).toBe(true);
  });

  it("never stats the token file when it is not authoritative", async () => {
    // Computing the value and then dropping it would leave the ENOENT
    // console.error branch reachable on every desktop install.
    let calls = 0;
    await invoke({
      ...BASE_DEPS,
      tokenFileIsAuthoritative: () => false,
      getTokenFilePath: () => {
        calls += 1;
        return "/tmp/tandem-test-should-not-be-stated";
      },
    });
    expect(calls).toBe(0);
  });

  it("still reports the mtime on the authoritative arm", async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tandem-info-token-"));
    const tokenPath = path.join(dir, "auth-token");
    await fs.promises.writeFile(tokenPath, "not-a-real-token", "utf-8");
    try {
      const body = await invoke({
        ...BASE_DEPS,
        tokenFileIsAuthoritative: () => true,
        getTokenFilePath: () => tokenPath,
      });
      expect("tokenRotatedAt" in body).toBe(true);
      expect(typeof body.tokenRotatedAt).toBe("number");
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  });

  it("still reports null (not omitted) on the authoritative arm with no file", async () => {
    // Without this, "omit always" passes the two specs above while silently
    // removing the panel for every npm user.
    const body = await invoke({
      ...BASE_DEPS,
      tokenFileIsAuthoritative: () => true,
      getTokenFilePath: () => `/tmp/tandem-test-no-such-token-${Date.now()}`,
    });
    expect("tokenRotatedAt" in body).toBe(true);
    expect(body.tokenRotatedAt).toBeNull();
  });
});
