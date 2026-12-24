import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createKeychain,
  KEYCHAIN_SERVICE_MODELS,
  type KeychainBackend,
} from "../../../src/server/integrations/keychain.js";
import {
  API_MODELS_SECRET,
  type ModelsRoutesDeps,
  registerModelsRoutes,
} from "../../../src/server/models/api-routes.js";
import { modelKeyFor } from "../../../src/server/models/model-keys.js";
import {
  __resetModelRegistryForTests,
  getModelsEtag,
  hashModelsFile,
  persistModelsFile,
  persistModelsFileIfMatch,
  primeModelStoreCache,
} from "../../../src/server/models/registry.js";
import { createModelStore } from "../../../src/server/models/store.js";
import {
  TANDEM_ALLOW_UNAUTHENTICATED_LAN_ENV,
  TAURI_HOSTNAME,
} from "../../../src/shared/constants.js";
import {
  API_MODELS,
  ERROR_CODE_OWN_WINDOW_ONLY,
  type ModelsFile,
  OWN_WINDOW_ONLY_MESSAGE,
} from "../../../src/shared/models/contract.js";
import { withEnvOverride } from "../../helpers/env-override.js";
import { desktopSidecarPolicy } from "../../helpers/own-window-policy.js";

/**
 * Unit tests for `registerModelsRoutes` (#659).
 *
 * Covers the same security gates as the integration secrets routes plus
 * where a local model's API key goes (#2778): `model-keys.json`, with its
 * address, and never the keychain, which holds only old cloud keys (#659).
 */

const passthrough = (_req: Request, _res: Response, next: NextFunction) => next();

function memoryBackend(): KeychainBackend & { entries: Map<string, string> } {
  const entries = new Map<string, string>();
  const key = (service: string, account: string) => `${service}::${account}`;
  return {
    entries,
    get(service, account) {
      return entries.get(key(service, account)) ?? null;
    },
    set(service, account, secret) {
      entries.set(key(service, account), secret);
    },
    delete(service, account) {
      return entries.delete(key(service, account));
    },
  };
}

function makeApp(deps: ModelsRoutesDeps): Express {
  const app = express();
  app.use(express.json());
  registerModelsRoutes(app, passthrough, passthrough, deps);
  return app;
}

function makeAppWithRemoteAddress(deps: ModelsRoutesDeps, addr: string): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    Object.defineProperty(req.socket, "remoteAddress", {
      value: addr,
      configurable: true,
    });
    next();
  });
  registerModelsRoutes(app, passthrough, passthrough, deps);
  return app;
}

async function request(
  app: Express,
  method: "GET" | "POST" | "DELETE",
  url: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1", async () => {
      const address = server.address();
      if (typeof address !== "object" || address === null) {
        server.close();
        reject(new Error("no address"));
        return;
      }
      const port = address.port;
      try {
        const headers: Record<string, string> = {
          Origin: `http://${TAURI_HOSTNAME}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...(extraHeaders ?? {}),
        };
        const res = await fetch(`http://127.0.0.1:${port}${url}`, {
          method,
          headers,
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        const ct = res.headers.get("content-type") ?? "";
        const payload = ct.includes("application/json")
          ? await res.json().catch(() => null)
          : await res.text();
        resolve({ status: res.status, body: payload });
      } catch (err) {
        reject(err);
      } finally {
        server.close();
      }
    });
  });
}

describe("models API routes", () => {
  let backend: ReturnType<typeof memoryBackend>;
  let deps: ModelsRoutesDeps;

  beforeEach(() => {
    backend = memoryBackend();
    deps = {
      ownWindow: desktopSidecarPolicy(),
      keychain: createKeychain({ service: KEYCHAIN_SERVICE_MODELS, backend }),
    };
  });

  describe(`POST/DELETE ${API_MODELS_SECRET}`, () => {
    const endpoint = "http://192.168.1.50:11434";
    let dir: string;
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-model-keys-"));
      __resetModelRegistryForTests(dir);
    });
    afterEach(() => {
      __resetModelRegistryForTests();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    it("saves a key in model-keys.json with its address, never in the keychain", async () => {
      const app = makeApp(deps);
      const secret = "sk-test-DO-NOT-USE";
      const res = await request(app, "POST", "/api/models/secrets/ref-abc", { secret, endpoint });
      expect(res.status).toBe(204);
      expect(modelKeyFor("ref-abc", endpoint)).toBe(secret);
      expect(backend.entries.size).toBe(0);
    });

    it.each([
      ["none", undefined],
      ["a public address", "http://8.8.8.8:11434"],
      ["a host name", "http://ollama.example:11434"],
    ])("refuses a key with %s for its address, and saves nothing", async (_name, bad) => {
      const app = makeApp(deps);
      const res = await request(app, "POST", "/api/models/secrets/ref-1", {
        secret: "sk",
        endpoint: bad,
      });
      expect(res.status).toBe(400);
      expect(fs.readdirSync(dir)).toEqual([]);
    });

    it("refuses a key that cannot go in a header, without echoing it", async () => {
      const app = makeApp(deps);
      const res = await request(app, "POST", "/api/models/secrets/ref-1", {
        secret: "sk-LEAK\r\nx: y",
        endpoint,
      });
      expect(res.status).toBe(400);
      expect((res.body as { code?: string }).code).toBe("INVALID_SECRET");
      expect(JSON.stringify(res.body)).not.toContain("LEAK");
    });

    it("a failed save answers 500, and neither the answer nor the log holds the key", async () => {
      fs.rmSync(dir, { recursive: true });
      fs.writeFileSync(dir, "not a folder");
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const app = makeApp(deps);
      const res = await request(app, "POST", "/api/models/secrets/ref-1", {
        secret: "sk-LEAK",
        endpoint,
      });
      expect(res.status).toBe(500);
      expect(JSON.stringify([res.body, log.mock.calls])).not.toContain("LEAK");
      log.mockRestore();
    });

    it("deletes an old cloud key from the keychain, and works with no keychain at all", async () => {
      backend.set(KEYCHAIN_SERVICE_MODELS, "old", "sk-cloud");
      const res = await request(makeApp(deps), "DELETE", "/api/models/secrets/old");
      expect(res.body).toEqual({ existed: true });
      expect(backend.entries.size).toBe(0);

      backend.delete = () => {
        throw new Error("no keychain");
      };
      const app = makeApp(deps);
      await request(app, "POST", "/api/models/secrets/ref-1", { secret: "x", endpoint });
      expect((await request(app, "DELETE", "/api/models/secrets/ref-1")).body).toEqual({
        existed: true,
      });
    });

    it("rejects a missing/empty secret with 400", async () => {
      const app = makeApp(deps);
      const res = await request(app, "POST", "/api/models/secrets/ref-1", { secret: "" });
      expect(res.status).toBe(400);
      expect((res.body as { code?: string }).code).toBe("INVALID_SECRET");
    });

    it("rejects a non-string secret with 400", async () => {
      const app = makeApp(deps);
      const res = await request(app, "POST", "/api/models/secrets/ref-1", { secret: 12345 });
      expect(res.status).toBe(400);
    });

    it("rejects an oversized secret with 400", async () => {
      const app = makeApp(deps);
      const res = await request(app, "POST", "/api/models/secrets/ref-1", {
        secret: "x".repeat(8193),
      });
      expect(res.status).toBe(400);
    });

    it("rejects an invalid ref shape with 400", async () => {
      const app = makeApp(deps);
      // Slashes are not in the allowed charset (defends against path traversal).
      const res = await request(app, "POST", "/api/models/secrets/ref%2Fwith%2Fslash", {
        secret: "x",
      });
      expect(res.status).toBe(400);
    });

    it("deletes a stored secret and reports existed=true", async () => {
      const app = makeApp(deps);
      await request(app, "POST", "/api/models/secrets/ref-1", { secret: "x", endpoint });
      const res = await request(app, "DELETE", "/api/models/secrets/ref-1");
      expect(res.status).toBe(200);
      expect((res.body as { existed: boolean }).existed).toBe(true);
    });

    it("delete of a non-existent ref reports existed=false", async () => {
      const app = makeApp(deps);
      const res = await request(app, "DELETE", "/api/models/secrets/ref-ghost");
      expect(res.status).toBe(200);
      expect((res.body as { existed: boolean }).existed).toBe(false);
    });
  });

  describe("security gates", () => {
    it("rejects a non-allowlisted Origin on POST", async () => {
      const app = makeApp(deps);
      const res = await request(
        app,
        "POST",
        "/api/models/secrets/ref-1",
        { secret: "x" },
        { Origin: "https://evil.example" },
      );
      expect(res.status).toBe(403);
      expect((res.body as { code?: string }).code).toBe("OWN_WINDOW_ONLY");
    });

    it("rejects a non-allowlisted Origin on DELETE", async () => {
      const app = makeApp(deps);
      const res = await request(app, "DELETE", "/api/models/secrets/ref-1", undefined, {
        Origin: "https://evil.example",
      });
      expect(res.status).toBe(403);
    });

    it("with TANDEM_ALLOW_UNAUTHENTICATED_LAN=1, non-loopback callers are still rejected", async () => {
      await withEnvOverride(TANDEM_ALLOW_UNAUTHENTICATED_LAN_ENV, "1", async () => {
        const app = makeAppWithRemoteAddress(deps, "10.0.0.5");
        const res = await request(app, "POST", "/api/models/secrets/ref-1", {
          secret: "x",
        });
        expect(res.status).toBe(403);
      });
    });
  });
});

describe(`POST ${API_MODELS} (ETag write-through, #1123 M1a/M2)`, () => {
  let tmpDir: string;
  let deps: ModelsRoutesDeps;

  const validFile: ModelsFile = {
    schemaVersion: 1,
    models: [
      {
        id: "m-1",
        provider: "local-ollama",
        displayName: "Local",
        modelId: "qwen2.5:14b-instruct",
        endpoint: "http://127.0.0.1:11434",
        enabled: true,
      },
    ],
    defaultModelId: "m-1",
  };

  /** Envelope with the CURRENT server etag as ifMatch (the client always GETs first). */
  const withCurrentEtag = (file: unknown) => ({ file, ifMatch: getModelsEtag() });

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tandem-models-route-"));
    __resetModelRegistryForTests(tmpDir);
    deps = {
      ownWindow: desktopSidecarPolicy(),
      keychain: createKeychain({ service: KEYCHAIN_SERVICE_MODELS, backend: memoryBackend() }),
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(async () => {
    __resetModelRegistryForTests();
    vi.restoreAllMocks();
    if (tmpDir) await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  it("persists a valid file with a matching ifMatch and returns the new etag; disk round-trips", async () => {
    const app = makeApp(deps);
    const res = await request(app, "POST", API_MODELS, withCurrentEtag(validFile));
    expect(res.status).toBe(200);
    expect((res.body as { etag?: string }).etag).toBe(getModelsEtag());
    expect(await createModelStore(tmpDir).read()).toEqual(validFile);
  });

  it("single-flights concurrent writes: the second in-flight writer gets busy (→ 429)", async () => {
    // The single-flight `busy` check is SYNCHRONOUS and runs before the write's
    // `await`, so two overlapping calls are deterministic: call 1 sets the flag
    // and suspends on the disk write; call 2 sees the flag still set and returns
    // busy without racing the compare-and-write. Guards the TOCTOU the whole
    // optimistic-concurrency model rests on (a dropped flag → double-commit).
    const etag = getModelsEtag(); // empty baseline; matches for both callers
    const [r1, r2] = await Promise.all([
      persistModelsFileIfMatch(validFile, etag, { source: "unspecified", reconcile: false }),
      persistModelsFileIfMatch(validFile, etag, { source: "unspecified", reconcile: false }),
    ]);
    const results = [r1, r2];
    expect(results.filter((r) => r.ok).length).toBe(1); // exactly one committed
    expect(results.filter((r) => !r.ok && r.reason === "busy").length).toBe(1); // the other, busy
  });

  it("rejects a stale ifMatch with 409 MODELS_STALE and does NOT write", async () => {
    const app = makeApp(deps);
    const stale = getModelsEtag(); // etag of the empty baseline
    await request(app, "POST", API_MODELS, { file: validFile, ifMatch: stale }); // advances etag
    const before = getModelsEtag();
    const res = await request(app, "POST", API_MODELS, {
      file: { ...validFile, defaultModelId: null },
      ifMatch: stale, // now stale
    });
    expect(res.status).toBe(409);
    expect((res.body as { code?: string }).code).toBe("MODELS_STALE");
    expect((res.body as { etag?: string }).etag).toBe(before); // current etag, for reconcile
    expect((res.body as { file?: unknown }).file).toBeUndefined(); // no file body leaked
    expect(getModelsEtag()).toBe(before); // unchanged — no write happened
  });

  it("rejects a missing ifMatch with 400", async () => {
    const app = makeApp(deps);
    const res = await request(app, "POST", API_MODELS, { file: validFile });
    expect(res.status).toBe(400);
    expect((res.body as { code?: string }).code).toBe("INVALID_MODELS_FILE");
  });

  it("rejects a malformed file with 400 INVALID_MODELS_FILE (no disk write)", async () => {
    const app = makeApp(deps);
    const res = await request(app, "POST", API_MODELS, withCurrentEtag({ schemaVersion: 1 }));
    expect(res.status).toBe(400);
    expect((res.body as { code?: string }).code).toBe("INVALID_MODELS_FILE");
    expect(await createModelStore(tmpDir).read()).toEqual({
      schemaVersion: 1,
      models: [],
      defaultModelId: null,
    });
  });

  it("rejects an unknown key (.strict) — a plaintext apiKey can never persist", async () => {
    const app = makeApp(deps);
    const dirty = {
      ...validFile,
      models: [{ ...validFile.models[0], apiKey: "sk-PLAINTEXT" }],
    };
    const res = await request(app, "POST", API_MODELS, withCurrentEtag(dirty));
    expect(res.status).toBe(400);
  });

  it("etag is stable across a write→read cycle (no 409 on the first post-restart write)", async () => {
    const app = makeApp(deps);
    await request(app, "POST", API_MODELS, withCurrentEtag(validFile));
    const afterPost = getModelsEtag();
    // Simulate a restart: drop the cache, re-read from disk (Zod reorders keys),
    // and re-derive the etag. It MUST match, else a client's stored etag 409s.
    __resetModelRegistryForTests(tmpDir);
    await primeModelStoreCache();
    expect(getModelsEtag()).toBe(afterPost);
  });

  // #2404: the test is Tandem's own window, not the shared allowlist — which
  // admits `127.0.0.1` and `tauri.localhost` on any port.
  it.each(["https://evil.example", "http://127.0.0.1:8080", "http://tauri.localhost:8080", "null"])(
    "refuses an Origin that is not Tandem's own window (%s) and writes nothing",
    async (origin) => {
      const app = makeApp(deps);
      const etag = getModelsEtag();
      const res = await request(app, "POST", API_MODELS, withCurrentEtag(validFile), {
        Origin: origin,
      });
      expect(res.status).toBe(403);
      expect(res.body).toEqual({
        error: "FORBIDDEN",
        code: ERROR_CODE_OWN_WINDOW_ONLY,
        message: OWN_WINDOW_ONLY_MESSAGE,
      });
      expect(getModelsEtag()).toBe(etag);
    },
  );

  it("with TANDEM_ALLOW_UNAUTHENTICATED_LAN=1, non-loopback callers are still rejected", async () => {
    await withEnvOverride(TANDEM_ALLOW_UNAUTHENTICATED_LAN_ENV, "1", async () => {
      const app = makeAppWithRemoteAddress(deps, "10.0.0.5");
      const res = await request(app, "POST", API_MODELS, withCurrentEtag(validFile));
      expect(res.status).toBe(403);
    });
  });
});

describe(`GET ${API_MODELS} (load source, #1123 M2)`, () => {
  let tmpDir: string;
  let deps: ModelsRoutesDeps;

  const seedFile = {
    schemaVersion: 1 as const,
    models: [
      {
        id: "m-local",
        provider: "local-ollama" as const,
        displayName: "Local Qwen",
        modelId: "qwen2.5:14b-instruct",
        endpoint: "http://127.0.0.1:11434",
        enabled: true,
      },
      {
        id: "m-cloud",
        provider: "anthropic" as const,
        displayName: "Claude",
        modelId: "claude-opus-4-8",
        apiKeyRef: "ref-secret-handle",
        enabled: false,
      },
    ],
    defaultModelId: "m-local",
  };

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tandem-models-get-"));
    __resetModelRegistryForTests(tmpDir);
    deps = {
      ownWindow: desktopSidecarPolicy(),
      keychain: createKeychain({ service: KEYCHAIN_SERVICE_MODELS, backend: memoryBackend() }),
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    await persistModelsFile(seedFile); // warms cache + writes disk
  });

  afterEach(async () => {
    __resetModelRegistryForTests();
    vi.restoreAllMocks();
    if (tmpDir) await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  it("loopback caller gets the full file + the current etag", async () => {
    const app = makeApp(deps);
    const res = await request(app, "GET", API_MODELS);
    expect(res.status).toBe(200);
    const body = res.body as { file: typeof seedFile; etag: string };
    expect(body.file).toEqual(seedFile); // endpoint + apiKeyRef present for loopback
    expect(body.etag).toBe(getModelsEtag());
    expect(body.etag).toMatch(/^[0-9a-f]{64}$/); // sha-256 hex
  });

  it("non-loopback caller gets an allowlist-scrubbed file (no endpoint / apiKeyRef)", async () => {
    const app = makeAppWithRemoteAddress(deps, "10.0.0.5");
    const res = await request(app, "GET", API_MODELS);
    expect(res.status).toBe(200);
    const body = res.body as { file: typeof seedFile; etag: string };
    // Same identity fields, but endpoint (host/port disclosure) + apiKeyRef stripped.
    for (const entry of body.file.models) {
      expect(entry).not.toHaveProperty("endpoint");
      expect(entry).not.toHaveProperty("apiKeyRef");
      expect(entry).toHaveProperty("id");
      expect(entry).toHaveProperty("provider");
      expect(entry).toHaveProperty("enabled");
    }
    expect(JSON.stringify(body)).not.toContain("11434");
    expect(JSON.stringify(body)).not.toContain("ref-secret-handle");
    expect(body.file.defaultModelId).toBe("m-local"); // non-sensitive, retained
    // Q5: the LAN etag is hashed over the SCRUBBED file, so it does NOT equal the
    // full-file etag — otherwise it would leak that a hidden field changed.
    expect(body.etag).toMatch(/^[0-9a-f]{64}$/);
    expect(body.etag).not.toBe(getModelsEtag());
    expect(body.etag).toBe(hashModelsFile(body.file)); // hash of exactly what LAN received
  });

  it("etag is deterministic and changes when the registry changes", async () => {
    const app = makeApp(deps);
    const first = (await request(app, "GET", API_MODELS)).body as { etag: string };
    const second = (await request(app, "GET", API_MODELS)).body as { etag: string };
    expect(first.etag).toBe(second.etag); // same content → same etag
    await persistModelsFile({ ...seedFile, defaultModelId: null });
    const third = (await request(app, "GET", API_MODELS)).body as { etag: string };
    expect(third.etag).not.toBe(first.etag); // content changed → etag changed
  });
});
