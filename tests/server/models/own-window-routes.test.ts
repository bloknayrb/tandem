import fs from "node:fs";
import { request as httpRequest, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { validateOriginHeader } from "@modelcontextprotocol/server";
import express, { type Express } from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createKeychain,
  KEYCHAIN_SERVICE_MODELS,
  type KeychainBackend,
} from "../../../src/server/integrations/keychain.js";
import { sdkAppOptionsFor } from "../../../src/server/mcp/api-body-preparse.js";
import { apiMiddleware } from "../../../src/server/mcp/api-routes.js";
import { startMcpServerHttp } from "../../../src/server/mcp/server.js";
import { registerModelsRoutes } from "../../../src/server/models/api-routes.js";
import {
  __flushLocalModelAnnouncedForTests,
  LOCAL_MODEL_ANNOUNCED_FILE_NAME,
} from "../../../src/server/models/local-model-announced.js";
import {
  __resetLocalModelSettingsForTests,
  EDITING_ON_NOTICE_KEY,
  isLocalModelEditingEnabled,
  LOCAL_MODEL_SETTINGS_FILE_NAME,
} from "../../../src/server/models/local-model-settings.js";
import { MODEL_KEYS_FILE_NAME } from "../../../src/server/models/model-keys.js";
import { type BoundAddress, createOwnWindowPolicy } from "../../../src/server/models/own-window.js";
import {
  __resetModelRegistryForTests,
  getCachedModelsFile,
  getModelsEtag,
} from "../../../src/server/models/registry.js";
import { MODELS_FILE_NAME } from "../../../src/server/models/store.js";
import {
  ownWindowSubscriberCount,
  resetForTesting as resetNotifications,
} from "../../../src/server/notifications.js";
import { isTauriSidecar, TAURI_SIDECAR_ARGV_FLAG } from "../../../src/server/platform.js";
import { clearStartupNotices, getStartupNotices } from "../../../src/server/startup-notices.js";
import {
  BYO_MODELS_ENABLED,
  TAURI_HOSTNAME,
  TAURI_LINUX_ORIGIN,
} from "../../../src/shared/constants.js";
import {
  API_MODELS,
  API_MODELS_CHAT_ANSWERER,
  API_MODELS_LOCAL_SETTINGS,
  ERROR_CODE_MODELS_STALE,
  ERROR_CODE_OWN_WINDOW_ONLY,
  MODELS_DEV_ORIGIN_ENV,
  type ModelsEntry,
  type ModelsFile,
  OWN_WINDOW_ONLY_MESSAGE,
} from "../../../src/shared/models/contract.js";
import { allocPort } from "../../helpers/alloc-port.js";

/**
 * Only Tandem's own window can change the local-model settings (#2404, R1).
 *
 * `POST /api/models` and `POST /api/models/local-settings` accept a request
 * only when the browser-set `Origin` is exactly one of Tandem's own page
 * origins. Every refusal here asserts the refusal itself (the code and the
 * sentence) and the BYTES of the files, not only a status.
 *
 * Two harnesses:
 *  - the real server (`startMcpServerHttp`), which follows the shipped flag:
 *    the whole chain including the pre-parse router, the Host checks and the
 *    development allowance read from the environment (its dark-only cases are
 *    in `own-window-routes-dark.test.ts`);
 *  - `registerModelsRoutes` with the real `apiMiddleware`, where the settings
 *    route can be lit.
 *
 * Requests go through `node:http`, so `Host`, `Origin` and `Content-Type` are
 * exactly what the case says and nothing more.
 */

const E2E_VITE_ORIGIN = "http://127.0.0.1:4573";
const VITE_DEV_ORIGIN = "http://127.0.0.1:5173";

const localModel: ModelsEntry = {
  id: "m-1",
  provider: "local-ollama",
  displayName: "Local",
  modelId: "qwen2.5:14b-instruct",
  endpoint: "http://127.0.0.1:11434",
  enabled: true,
};
const fileWith = (...models: ModelsEntry[]): ModelsFile => ({
  schemaVersion: 1,
  models,
  defaultModelId: null,
});

interface Answer {
  status: number;
  text: string;
  json: Record<string, unknown> | null;
  headers: Record<string, string | string[] | undefined>;
}

interface SendOpts {
  method?: "GET" | "POST" | "DELETE";
  /** Omitted → no Origin header at all. */
  origin?: string;
  /** Omitted → the real `127.0.0.1:<port>`. */
  host?: string;
  contentType?: string;
  body?: string;
  /** Omitted → no `Sec-Fetch-Site` header. */
  secFetchSite?: string;
}

function send(port: number, urlPath: string, opts: SendOpts = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { Host: opts.host ?? `127.0.0.1:${port}` };
    if (opts.origin !== undefined) headers.Origin = opts.origin;
    if (opts.secFetchSite !== undefined) headers["Sec-Fetch-Site"] = opts.secFetchSite;
    if (opts.contentType !== undefined) headers["Content-Type"] = opts.contentType;
    if (opts.body !== undefined) headers["Content-Length"] = String(Buffer.byteLength(opts.body));
    const req = httpRequest(
      { hostname: "127.0.0.1", port, path: urlPath, method: opts.method ?? "POST", headers },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => {
          text += c;
        });
        res.on("end", () => {
          let json: Record<string, unknown> | null = null;
          try {
            const parsed: unknown = JSON.parse(text);
            if (parsed && typeof parsed === "object") json = parsed as Record<string, unknown>;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode ?? 0, text, json, headers: res.headers });
        });
      },
    );
    req.on("error", reject);
    req.end(opts.body);
  });
}

const JSON_CT = "application/json";
const modelsBody = (file: ModelsFile, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ file, ifMatch: getModelsEtag(), ...extra });

function expectOwnWindowRefusal(res: Answer): void {
  expect(res.status).toBe(403);
  expect(res.json).toEqual({
    error: "FORBIDDEN",
    code: ERROR_CODE_OWN_WINDOW_ONLY,
    message: OWN_WINDOW_ONLY_MESSAGE,
  });
  expect(ERROR_CODE_OWN_WINDOW_ONLY).toBe("OWN_WINDOW_ONLY");
}

/**
 * A refusal of `origin` by whichever check meets it first. Since MCP SDK v2 the
 * sub-app in front of `/api` refuses an origin that is not this computer (#1505),
 * so only a local one reaches the own-window test.
 */
function expectOriginRefusal(res: Answer, origin: string | undefined): void {
  const outer = validateOriginHeader(origin, sdkAppOptionsFor("127.0.0.1").allowedOrigins ?? []);
  if (outer.ok) {
    expectOwnWindowRefusal(res);
    return;
  }
  expect(res.status).toBe(403);
  expect(res.json).toMatchObject({ error: { message: outer.message } });
}

/** The bytes of a file, or null when it does not exist. */
function bytes(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

const memoryBackend = (): KeychainBackend => {
  const map = new Map<string, string>();
  const key = (service: string, account: string) => `${service}::${account}`;
  return {
    get: (service, account) => map.get(key(service, account)) ?? null,
    set: (service, account, value) => {
      map.set(key(service, account), value);
    },
    delete: (service, account) => map.delete(key(service, account)),
  };
};

/** Remove a temp dir once the record writes a test left queued have settled. */
async function removeDir(dir: string): Promise<void> {
  await __flushLocalModelAnnouncedForTests();
  await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
}

// ── The real server (it follows the shipped flag) ─────────────────────────────

describe("the real server: the two settings POSTs accept Tandem's own window only (#2404 R1)", () => {
  let dir: string;
  let modelsFile: string;
  let settingsFile: string;
  let server: Server;
  let port: number;
  let own: string;

  /**
   * Boot the real server. `sidecar: true` boots it the way the desktop app
   * does — with `--tauri-sidecar` in argv, which is what `isTauriSidecar()`
   * reads, once, as the server starts. Without it the server is an npm
   * install's: it has no desktop window, so the WebView's origins are not its
   * own (review of PR #2413, item 1).
   */
  async function boot(devOrigin?: string, opts: { sidecar?: boolean } = {}): Promise<void> {
    if (devOrigin === undefined) vi.stubEnv("TANDEM_MODELS_DEV_ORIGIN", undefined as never);
    else vi.stubEnv("TANDEM_MODELS_DEV_ORIGIN", devOrigin);
    port = await allocPort();
    const argvBefore = [...process.argv];
    if (opts.sidecar) process.argv.push(TAURI_SIDECAR_ARGV_FLAG);
    try {
      expect(isTauriSidecar()).toBe(opts.sidecar === true);
      server = await startMcpServerHttp(port, "127.0.0.1");
    } finally {
      process.argv.length = 0;
      process.argv.push(...argvBefore);
    }
    own = `http://127.0.0.1:${port}`;
  }

  const DESKTOP_FORMS: Array<[string, string]> = [
    ["the desktop WebView on Windows", `http://${TAURI_HOSTNAME}`],
    ["the desktop WebView over https", `https://${TAURI_HOSTNAME}`],
    ["the desktop WebView on macOS and Linux", TAURI_LINUX_ORIGIN],
  ];

  /**
   * An accepted `{ editing: true }` POST to the settings route on the real
   * server, which follows the shipped flag (it takes no
   * `localModelSettingsEnabled`). Lit, the answer is a
   * `LocalModelSettingsPostResponse`, whose doc comment in
   * `src/shared/models/contract.ts` fixes the values: "`editing` is what the
   * server is acting on now; `persisted` says whether the disk agrees, i.e.
   * whether it will still hold after a restart." — so a successful On is
   * `{ editing: true, persisted: true }` with the file on disk saying so (the
   * 200 status is cited from `api-routes.ts` only). Dark, the route is 404 and
   * no file is written. The dark-only cases live in
   * `own-window-routes-dark.test.ts`.
   */
  function expectSettingsPostAccepted(res: Answer): void {
    if (BYO_MODELS_ENABLED) {
      expect(res.status, res.text).toBe(200);
      expect(res.json).toEqual({ editing: true, persisted: true });
      expect(JSON.parse(bytes(settingsFile) as string)).toMatchObject({ editing: true });
    } else {
      expect(res.status).toBe(404);
      expect(res.json).toEqual({ error: "NOT_FOUND" });
      expect(bytes(settingsFile)).toBeNull();
    }
  }

  beforeEach(async () => {
    dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tandem-own-window-real-"));
    modelsFile = path.join(dir, MODELS_FILE_NAME);
    settingsFile = path.join(dir, LOCAL_MODEL_SETTINGS_FILE_NAME);
    __resetModelRegistryForTests(dir);
    __resetLocalModelSettingsForTests(dir);
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(async () => {
    if (server) await close(server);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await removeDir(dir);
    __resetModelRegistryForTests();
    __resetLocalModelSettingsForTests();
  });

  describe("accepted", () => {
    it("POST /api/models from the page this server serves is written (npm-shaped server)", async () => {
      await boot();
      const res = await send(port, API_MODELS, {
        origin: own,
        contentType: JSON_CT,
        body: modelsBody(fileWith(localModel)),
      });
      expect(res.status, res.text).toBe(200);
      expect(res.json).toEqual({ etag: getModelsEtag() });
      expect(getCachedModelsFile().models).toEqual([localModel]);
      expect(JSON.parse(bytes(modelsFile) as string).models).toEqual([localModel]);
    });

    it("POST /api/models/local-settings from the page this server serves passes the origin test (recorded when lit, 404 when dark)", async () => {
      await boot();
      const res = await send(port, API_MODELS_LOCAL_SETTINGS, {
        origin: own,
        contentType: JSON_CT,
        body: JSON.stringify({ editing: true }),
      });
      expectSettingsPostAccepted(res);
    });

    // A server booted as the desktop app's sidecar: the WebView's origins are
    // its own window, alongside the page it serves.
    describe("a sidecar-shaped server (--tauri-sidecar in argv at boot)", () => {
      it.each([["the page this server serves", ""] as [string, string], ...DESKTOP_FORMS])(
        "POST /api/models from %s is written",
        async (_label, desktopOrigin) => {
          await boot(undefined, { sidecar: true });
          const res = await send(port, API_MODELS, {
            origin: desktopOrigin || own,
            contentType: JSON_CT,
            body: modelsBody(fileWith(localModel)),
          });
          expect(res.status, res.text).toBe(200);
          expect(res.json).toEqual({ etag: getModelsEtag() });
          expect(getCachedModelsFile().models).toEqual([localModel]);
          expect(JSON.parse(bytes(modelsFile) as string).models).toEqual([localModel]);
        },
      );

      it("ONE server, both own-window tests: the route's policy is fixed at boot, the notify stream's is read per request", async () => {
        const desktop = `http://${TAURI_HOSTNAME}`;
        await boot(undefined, { sidecar: true });
        // `boot` has restored argv: from here on this process no longer LOOKS
        // like a sidecar, though the server it started was one.
        expect(isTauriSidecar()).toBe(false);

        // 1. The route policy captured the answer when the server started, so
        //    a desktop-origin write is still the server's own window.
        const res = await send(port, API_MODELS, {
          origin: desktop,
          contentType: JSON_CT,
          body: modelsBody(fileWith(localModel)),
        });
        expect(res.status, res.text).toBe(200);
        expect(getCachedModelsFile().models).toEqual([localModel]);

        const openStream = async (): Promise<AbortController> => {
          const abort = new AbortController();
          const stream = await fetch(`http://127.0.0.1:${port}/api/notify-stream`, {
            headers: { Origin: desktop },
            signal: abort.signal,
          });
          expect(stream.status).toBe(200);
          return abort;
        };
        const closed = async (abort: AbortController): Promise<void> => {
          abort.abort();
          await vi.waitFor(() => expect(ownWindowSubscriberCount()).toBe(0));
        };

        // 2. The notify stream asks `isTauriSidecar()` on each request. With
        //    the flag in argv — as it is for the whole life of a real sidecar
        //    — a desktop-origin stream counts as Tandem's own window…
        const argvBefore = [...process.argv];
        process.argv.push(TAURI_SIDECAR_ARGV_FLAG);
        try {
          expect(ownWindowSubscriberCount()).toBe(0);
          const asSidecar = await openStream();
          expect(ownWindowSubscriberCount()).toBe(1);
          await closed(asSidecar);
        } finally {
          process.argv.length = 0;
          process.argv.push(...argvBefore);
        }

        // 3. …and without it (an npm install's server) the same stream is
        //    served but not counted: a notice written to it is not "told".
        const asNpm = await openStream();
        expect(ownWindowSubscriberCount()).toBe(0);
        asNpm.abort();
        // In a real process argv never changes, so the two readings always
        // agree; this test is what shows both read the same signal.
      });

      it.each(DESKTOP_FORMS)(
        "POST /api/models/local-settings from %s passes the origin test (recorded when lit, 404 when dark)",
        async (_label, origin) => {
          await boot(undefined, { sidecar: true });
          const res = await send(port, API_MODELS_LOCAL_SETTINGS, {
            origin,
            contentType: JSON_CT,
            body: JSON.stringify({ editing: true }),
          });
          expectSettingsPostAccepted(res);
        },
      );

      it("still refuses a desktop origin with a port, and another loopback port", async () => {
        await boot(undefined, { sidecar: true });
        for (const origin of [`http://${TAURI_HOSTNAME}:8080`, `http://127.0.0.1:${port + 1}`]) {
          for (const url of [API_MODELS, API_MODELS_LOCAL_SETTINGS]) {
            const res = await send(port, url, {
              origin,
              contentType: JSON_CT,
              body: url === API_MODELS ? modelsBody(fileWith(localModel)) : '{"editing":true}',
            });
            expectOwnWindowRefusal(res);
          }
        }
        expect(bytes(modelsFile)).toBeNull();
        expect(bytes(settingsFile)).toBeNull();
      });
    });

    it("the reconcile action's request ({ file, ifMatch, reconcile: true }) is written", async () => {
      await boot();
      const res = await send(port, API_MODELS, {
        origin: own,
        contentType: JSON_CT,
        body: modelsBody(fileWith(localModel), { reconcile: true }),
      });
      expect(res.status, res.text).toBe(200);
      expect(getCachedModelsFile().models).toEqual([localModel]);
    });
  });

  describe("refused, with nothing written", () => {
    const FOREIGN: Array<[string, (p: number) => string | undefined]> = [
      ["another loopback port", (p) => `http://127.0.0.1:${p + 1}`],
      ["the Vite dev origin with the variable unset", () => VITE_DEV_ORIGIN],
      ["the E2E client origin with the variable unset", () => E2E_VITE_ORIGIN],
      ["localhost on the bound port", (p) => `http://localhost:${p}`],
      ["tauri.localhost on port 8080", () => `http://${TAURI_HOSTNAME}:8080`],
      ["tauri.localhost on the bound port", (p) => `http://${TAURI_HOSTNAME}:${p}`],
      // This server is an npm install's (no sidecar argv): it has no desktop
      // window, so each desktop form is content on port 80 or 443 of this
      // computer browsed as `tauri.localhost` — refused, on both routes.
      ["the desktop WebView's origin (http), on an npm server", () => `http://${TAURI_HOSTNAME}`],
      ["the desktop WebView's origin (https), on an npm server", () => `https://${TAURI_HOSTNAME}`],
      ["the desktop WebView's origin (tauri://), on an npm server", () => TAURI_LINUX_ORIGIN],
      ["https on the bound port", (p) => `https://127.0.0.1:${p}`],
      ["the opaque origin null", () => "null"],
      ["a missing Origin", () => undefined],
      ["a site on the internet", () => "https://evil.example"],
    ];

    it.each(FOREIGN)("POST /api/models from %s", async (_label, origin) => {
      await boot();
      // A file already there: a refusal must leave its bytes alone.
      const seed = await send(port, API_MODELS, {
        origin: own,
        contentType: JSON_CT,
        body: modelsBody(fileWith(localModel)),
      });
      expect(seed.status).toBe(200);
      const before = bytes(modelsFile);
      const etag = getModelsEtag();
      expect(before).not.toBeNull();

      const res = await send(port, API_MODELS, {
        origin: origin(port),
        contentType: JSON_CT,
        body: modelsBody(fileWith({ ...localModel, endpoint: "http://127.0.0.1:9999" })),
      });
      expectOriginRefusal(res, origin(port));
      expect(bytes(modelsFile)).toBe(before);
      expect(getModelsEtag()).toBe(etag);
      expect(getCachedModelsFile().models).toEqual([localModel]);
    });

    it.each(FOREIGN)(
      "POST /api/models/local-settings from %s (403 now, where a foreign loopback port used to get 404)",
      async (_label, origin) => {
        await boot();
        for (const editing of [true, false]) {
          const res = await send(port, API_MODELS_LOCAL_SETTINGS, {
            origin: origin(port),
            contentType: JSON_CT,
            body: JSON.stringify({ editing }),
          });
          expectOriginRefusal(res, origin(port));
        }
        expect(bytes(settingsFile)).toBeNull();
        expect(isLocalModelEditingEnabled()).toBe(false);
      },
    );

    it("a forged Host with a matching Origin is refused by the Host check, before the origin test", async () => {
      await boot();
      for (const url of [API_MODELS, API_MODELS_LOCAL_SETTINGS]) {
        const res = await send(port, url, {
          host: `evil.example:${port}`,
          origin: `http://evil.example:${port}`,
          contentType: JSON_CT,
          body: url === API_MODELS ? modelsBody(fileWith(localModel)) : '{"editing":true}',
        });
        expect(res.status).toBe(403);
        // The Host allowlist answered, not the own-window test: a rebound host
        // never reaches it.
        expect(res.json?.code).not.toBe(ERROR_CODE_OWN_WINDOW_ONLY);
        expect(res.text).toMatch(/host/i);
      }
      expect(bytes(modelsFile)).toBeNull();
      expect(bytes(settingsFile)).toBeNull();
    });

    it("a forged Host cannot pass by presenting Tandem's own Origin either", async () => {
      await boot();
      const res = await send(port, API_MODELS, {
        host: `evil.example:${port}`,
        origin: own,
        contentType: JSON_CT,
        body: modelsBody(fileWith(localModel)),
      });
      expect(res.status).toBe(403);
      expect(bytes(modelsFile)).toBeNull();
    });

    it("echoing the Host back as the Origin never passes: tauri.localhost with the bound port", async () => {
      await boot();
      const res = await send(port, API_MODELS, {
        host: `${TAURI_HOSTNAME}:${port}`,
        origin: `http://${TAURI_HOSTNAME}:${port}`,
        contentType: JSON_CT,
        body: modelsBody(fileWith(localModel)),
      });
      // Whichever layer answers first (the SDK's Host check refuses this Host
      // on a loopback bind), it is a refusal and nothing is written.
      expect(res.status).toBe(403);
      expect(bytes(modelsFile)).toBeNull();
      expect(getCachedModelsFile().models).toEqual([]);
    });

    it("a text/plain POST with no body from a foreign origin is refused", async () => {
      await boot();
      for (const url of [API_MODELS, API_MODELS_LOCAL_SETTINGS]) {
        expectOwnWindowRefusal(
          await send(port, url, { origin: "http://127.0.0.1:8080", contentType: "text/plain" }),
        );
        expectOwnWindowRefusal(await send(port, url, { contentType: "text/plain" }));
      }
      expect(bytes(modelsFile)).toBeNull();
      expect(bytes(settingsFile)).toBeNull();
    });

    it("a text/plain POST with no body from Tandem's own page writes nothing: 400 for models", async () => {
      await boot();
      const res = await send(port, API_MODELS, { origin: own, contentType: "text/plain" });
      expect(res.status).toBe(400);
      expect(res.json?.code).not.toBe(ERROR_CODE_OWN_WINDOW_ONLY);
      const withText = await send(port, API_MODELS, {
        origin: own,
        contentType: "text/plain",
        body: modelsBody(fileWith(localModel)),
      });
      expect(withText.status).toBe(400);
      expect(bytes(modelsFile)).toBeNull();
      expect(getCachedModelsFile().models).toEqual([]);
    });
  });

  describe("the origin is decided before the body is read", () => {
    const OVERSIZE = JSON.stringify({ file: { pad: "x".repeat(150_000) }, ifMatch: "" });
    const MALFORMED = '{"file": ';

    it.each([API_MODELS, API_MODELS_LOCAL_SETTINGS, API_MODELS_CHAT_ANSWERER])(
      "%s: an over-limit body from a foreign origin is 403 OWN_WINDOW_ONLY, not 413",
      async (url) => {
        await boot();
        expect(OVERSIZE.length).toBeGreaterThan(100_000);
        expectOwnWindowRefusal(
          await send(port, url, {
            origin: "http://127.0.0.1:8080",
            contentType: JSON_CT,
            body: OVERSIZE,
          }),
        );
        // …and it is the size limit that answers Tandem's own page.
        const mine = await send(port, url, { origin: own, contentType: JSON_CT, body: OVERSIZE });
        expect(mine.status).toBe(413);
      },
    );

    it.each([API_MODELS, API_MODELS_LOCAL_SETTINGS, API_MODELS_CHAT_ANSWERER])(
      "%s: a malformed JSON body from a foreign origin is 403 OWN_WINDOW_ONLY, not 400",
      async (url) => {
        await boot();
        expectOwnWindowRefusal(
          await send(port, url, {
            origin: "http://127.0.0.1:8080",
            contentType: JSON_CT,
            body: MALFORMED,
          }),
        );
        const mine = await send(port, url, { origin: own, contentType: JSON_CT, body: MALFORMED });
        expect(mine.status).toBe(400);
        expect(bytes(modelsFile)).toBeNull();
      },
    );
  });

  describe("the development allowance (TANDEM_MODELS_DEV_ORIGIN)", () => {
    it("set to the Vite dev origin: exactly that origin is admitted, and Tandem's own still are", async () => {
      await boot(VITE_DEV_ORIGIN);
      const res = await send(port, API_MODELS, {
        origin: VITE_DEV_ORIGIN,
        contentType: JSON_CT,
        body: modelsBody(fileWith(localModel)),
      });
      expect(res.status, res.text).toBe(200);
      expect(getCachedModelsFile().models).toEqual([localModel]);
      const before = bytes(modelsFile);

      for (const origin of [
        "http://127.0.0.1:5174",
        "http://127.0.0.1:51730",
        "http://127.0.0.1:517",
        "http://localhost:5173",
        "https://127.0.0.1:5173",
        `${VITE_DEV_ORIGIN}/`,
        E2E_VITE_ORIGIN,
      ]) {
        expectOwnWindowRefusal(
          await send(port, API_MODELS, {
            origin,
            contentType: JSON_CT,
            body: modelsBody(fileWith()),
          }),
        );
        expectOwnWindowRefusal(
          await send(port, API_MODELS_LOCAL_SETTINGS, {
            origin,
            contentType: JSON_CT,
            body: '{"editing":true}',
          }),
        );
      }
      expect(bytes(modelsFile)).toBe(before);

      const mine = await send(port, API_MODELS, {
        origin: own,
        contentType: JSON_CT,
        body: modelsBody(fileWith()),
      });
      expect(mine.status).toBe(200);
      // The settings route passes the origin test for the allowance origin too:
      // the write is made when lit (#2404 item 4: "a write it admits is
      // announced"), and the route is 404 when dark.
      const settings = await send(port, API_MODELS_LOCAL_SETTINGS, {
        origin: VITE_DEV_ORIGIN,
        contentType: JSON_CT,
        body: '{"editing":true}',
      });
      expect(settings.status).toBe(BYO_MODELS_ENABLED ? 200 : 404);
    });

    it("logs one line at boot when the allowance is active", async () => {
      await boot(VITE_DEV_ORIGIN);
      const lines = vi
        .mocked(console.error)
        .mock.calls.map((c) => String(c[0]))
        .filter((l) => l.includes(MODELS_DEV_ORIGIN_ENV));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(VITE_DEV_ORIGIN);
    });

    it("unset: nothing about it is logged", async () => {
      await boot();
      const lines = vi
        .mocked(console.error)
        .mock.calls.map((c) => String(c[0]))
        .filter((l) => l.includes(MODELS_DEV_ORIGIN_ENV));
      expect(lines).toEqual([]);
    });

    it.each([
      "*",
      "null",
      "",
      "http://127.0.0.1:5173,http://127.0.0.1:5174",
      "http://127.0.0.1:5000-6000",
      "http://127.0.0.1:",
      "http://127.0.0.1",
      "http://localhost:5173",
      "http://192.168.1.5:5173",
      "http://127.0.0.1:5173/",
    ])(
      "a malformed value (%j) boots the server, is logged as refused, and admits nothing extra",
      async (value) => {
        await boot(value);
        const lines = vi
          .mocked(console.error)
          .mock.calls.map((c) => String(c[0]))
          .filter((l) => l.includes(MODELS_DEV_ORIGIN_ENV));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatch(/NOT active/);

        for (const origin of [
          VITE_DEV_ORIGIN,
          "http://127.0.0.1:5174",
          "http://127.0.0.1:5000",
          "http://localhost:5173",
          "http://192.168.1.5:5173",
          "null",
          value,
        ]) {
          if (origin === "") continue;
          expectOriginRefusal(
            await send(port, API_MODELS, {
              origin,
              contentType: JSON_CT,
              body: modelsBody(fileWith(localModel)),
            }),
            origin,
          );
        }
        expect(bytes(modelsFile)).toBeNull();
        // Tandem's own window is unaffected by a bad value.
        const mine = await send(port, API_MODELS, {
          origin: own,
          contentType: JSON_CT,
          body: modelsBody(fileWith(localModel)),
        });
        expect(mine.status).toBe(200);
      },
    );
  });

  // The POST /api/models handler alone, in either state (#1123). Kept here
  // unforced as well as in `own-window-routes-dark.test.ts`: this harness
  // starts no local-model collaborator, so nothing here is subscribed to the
  // registry's change listeners, and the claim is narrowed to the handler.
  // Its doc comment in `src/server/models/api-routes.ts`
  // (`makePostModelsHandler`): "The handler itself never touches the record of
  // what the user was told: it runs dark, and that record must not." In
  // production a lit server's collaborator writes that record from its
  // listener; this case does not speak for that.
  describe("the POST /api/models handler alone (no collaborator in this harness), in either state", () => {
    it("POST /api/models: written from an accepted origin (the reconcile), refused from any other; the handler itself writes only models.json", async () => {
      await boot();
      expectOwnWindowRefusal(
        await send(port, API_MODELS, {
          origin: "http://127.0.0.1:8080",
          contentType: JSON_CT,
          body: modelsBody(fileWith(localModel), { reconcile: true }),
        }),
      );
      expect(fs.readdirSync(dir)).toEqual([]);

      const mine = await send(port, API_MODELS, {
        origin: own,
        contentType: JSON_CT,
        body: modelsBody(fileWith(localModel), { reconcile: true }),
      });
      expect(mine.status, mine.text).toBe(200);
      // The handler itself writes no settings file, no record of what the
      // user was told and no marker (no collaborator listens here).
      expect(fs.readdirSync(dir)).toEqual([MODELS_FILE_NAME]);
      expect(bytes(path.join(dir, LOCAL_MODEL_ANNOUNCED_FILE_NAME))).toBeNull();
      expect(bytes(path.join(dir, "local-model-baseline.json"))).toBeNull();
    });
  });

  // #1123 item 31 (R2.2): once local models are on, the models read answers
  // only Tandem's own window, by the switch's read test. This server follows
  // the shipped flag, so the expectation does too: dark, the read is exactly
  // as before (the dark-only cases are in `own-window-routes-dark.test.ts`).
  describe("GET /api/models from elsewhere: refused lit, unchanged dark (#1123 item 31)", () => {
    it.each([
      ["a foreign loopback port", "http://127.0.0.1:8080"],
      ["no Origin and no Sec-Fetch-Site", undefined],
    ])(
      "GET /api/models from %s: lit 403 with no file in the body, dark the file and its etag",
      async (_label, origin) => {
        await boot();
        await send(port, API_MODELS, {
          origin: own,
          contentType: JSON_CT,
          body: modelsBody(fileWith(localModel)),
        });
        const res = await send(port, API_MODELS, { method: "GET", origin });
        if (BYO_MODELS_ENABLED) {
          expectOwnWindowRefusal(res);
          expect(res.text).not.toContain(localModel.endpoint);
        } else {
          expect(res.status).toBe(200);
          expect(res.json).toEqual({ file: getCachedModelsFile(), etag: getModelsEtag() });
        }
      },
    );

    it("GET /api/models from the page this server serves, or a same-origin request with no Origin, answers the file", async () => {
      await boot();
      await send(port, API_MODELS, {
        origin: own,
        contentType: JSON_CT,
        body: modelsBody(fileWith(localModel)),
      });
      for (const opts of [{ origin: own }, { secFetchSite: "same-origin" }]) {
        const res = await send(port, API_MODELS, { method: "GET", ...opts });
        expect(res.status, JSON.stringify(opts)).toBe(200);
        expect(res.json).toEqual({ file: getCachedModelsFile(), etag: getModelsEtag() });
      }
    });
  });
});

// ── registerModelsRoutes with the real middleware (the settings route lit) ────

describe("registerModelsRoutes, lit, with the real apiMiddleware (#2404 R1)", () => {
  let dir: string;
  let modelsFile: string;
  let settingsFile: string;
  let server: Server;
  let port: number;
  let own: string;
  let backend: KeychainBackend;

  async function boot(
    opts: { live?: boolean; allowance?: string; desktop?: boolean } = {},
  ): Promise<void> {
    let bound: BoundAddress | null = null;
    const app: Express = express();
    app.use(express.json());
    backend = memoryBackend();
    registerModelsRoutes(app, (_req, _res, next) => next(), apiMiddleware, {
      keychain: createKeychain({ service: KEYCHAIN_SERVICE_MODELS, backend }),
      ownWindow: createOwnWindowPolicy({
        getBound: () => bound,
        allowance: opts.allowance ?? null,
        desktop: opts.desktop === true,
      }),
      // Explicit either way, so `live: false` is dark whatever the shipped
      // flag says.
      localModelSettingsEnabled: opts.live !== false,
    });
    server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const addr = server.address();
    if (typeof addr !== "object" || addr === null) throw new Error("no address");
    bound = { address: addr.address, port: addr.port };
    port = addr.port;
    own = `http://127.0.0.1:${port}`;
  }

  const postSetting = (origin: string | undefined, editing: boolean) =>
    send(port, API_MODELS_LOCAL_SETTINGS, {
      origin,
      contentType: JSON_CT,
      body: JSON.stringify({ editing }),
    });

  beforeEach(async () => {
    dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tandem-own-window-lit-"));
    modelsFile = path.join(dir, MODELS_FILE_NAME);
    settingsFile = path.join(dir, LOCAL_MODEL_SETTINGS_FILE_NAME);
    __resetModelRegistryForTests(dir);
    __resetLocalModelSettingsForTests(dir);
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(async () => {
    if (server) await close(server);
    vi.restoreAllMocks();
    await removeDir(dir);
    __resetModelRegistryForTests();
    __resetLocalModelSettingsForTests();
  });

  it.each([
    ["the page this server serves (npm-shaped)", () => own, false],
    ["the page this server serves (desktop sidecar)", () => own, true],
    ["the desktop WebView on Windows", () => `http://${TAURI_HOSTNAME}`, true],
    ["the desktop WebView over https", () => `https://${TAURI_HOSTNAME}`, true],
    ["the desktop WebView on macOS and Linux", () => TAURI_LINUX_ORIGIN, true],
  ])("On and then Off from %s are both taken and written", async (_label, origin, desktop) => {
    await boot({ desktop });
    const on = await postSetting(origin(), true);
    expect(on.status, on.text).toBe(200);
    expect(on.json).toEqual({ editing: true, persisted: true });
    expect(JSON.parse(bytes(settingsFile) as string)).toEqual({ version: 1, editing: true });

    const off = await postSetting(origin(), false);
    expect(off.status).toBe(200);
    expect(off.json).toEqual({ editing: false, persisted: true });
    expect(isLocalModelEditingEnabled()).toBe(false);
  });

  it.each([
    ["http", `http://${TAURI_HOSTNAME}`],
    ["https", `https://${TAURI_HOSTNAME}`],
    ["tauri://", TAURI_LINUX_ORIGIN],
  ])(
    "an npm-shaped server refuses the desktop window's origin (%s) for On, Off and a model save: nothing written",
    async (_label, origin) => {
      await boot({ desktop: false });
      // Commenting on and a model saved, from this server's own page.
      expect((await postSetting(own, true)).status).toBe(200);
      const seeded = await send(port, API_MODELS, {
        origin: own,
        contentType: JSON_CT,
        body: modelsBody(fileWith(localModel)),
      });
      expect(seeded.status).toBe(200);
      await __flushLocalModelAnnouncedForTests();
      const settingsBefore = bytes(settingsFile);
      const modelsBefore = bytes(modelsFile);

      for (const editing of [false, true])
        expectOwnWindowRefusal(await postSetting(origin, editing));
      expectOwnWindowRefusal(
        await send(port, API_MODELS, {
          origin,
          contentType: JSON_CT,
          body: modelsBody(fileWith({ ...localModel, endpoint: "http://127.0.0.1:9999" })),
        }),
      );

      expect(bytes(settingsFile)).toBe(settingsBefore);
      expect(bytes(modelsFile)).toBe(modelsBefore);
      expect(isLocalModelEditingEnabled()).toBe(true);
    },
  );

  it("on an npm-shaped server, the desktop window's origin named by the allowance is admitted as an ALLOWANCE write: announced, not silent", async () => {
    resetNotifications();
    clearStartupNotices();
    await boot({ desktop: false, allowance: `http://${TAURI_HOSTNAME}` });
    const on = await postSetting(`http://${TAURI_HOSTNAME}`, true);
    expect(on.status, on.text).toBe(200);
    await __flushLocalModelAnnouncedForTests();
    // Not the user's own change: the #2403 warning is raised and held for replay…
    expect(getStartupNotices().map((n) => n.dedupKey)).toEqual([EDITING_ON_NOTICE_KEY]);
    // …and nothing is recorded as told, because no own-window stream got it.
    expect(bytes(path.join(dir, LOCAL_MODEL_ANNOUNCED_FILE_NAME))).toBeNull();
    // The other two forms are still refused.
    expectOwnWindowRefusal(await postSetting(TAURI_LINUX_ORIGIN, false));
    resetNotifications();
    clearStartupNotices();
  });

  it.each([
    ["another loopback port", (p: number) => `http://127.0.0.1:${p + 1}`],
    ["an allowlisted loopback port (8080)", () => "http://127.0.0.1:8080"],
    ["the Vite dev origin", () => VITE_DEV_ORIGIN],
    ["localhost on the bound port", (p: number) => `http://localhost:${p}`],
    ["tauri.localhost on port 8080", () => `http://${TAURI_HOSTNAME}:8080`],
    ["the opaque origin null", () => "null"],
    ["a missing Origin", () => undefined],
  ])("On from %s is refused: still off, no file", async (_label, origin) => {
    await boot();
    expectOwnWindowRefusal(await postSetting(origin(port), true));
    expect(isLocalModelEditingEnabled()).toBe(false);
    expect(bytes(settingsFile)).toBeNull();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it.each([
    ["an allowlisted loopback port (8080)", () => "http://127.0.0.1:8080"],
    ["tauri.localhost on port 8080", () => `http://${TAURI_HOSTNAME}:8080`],
    ["the opaque origin null", () => "null"],
    ["a missing Origin", () => undefined],
  ])(
    "Off follows the same rule as On: Off from %s is refused, and it stays on",
    async (_label, origin) => {
      await boot();
      expect((await postSetting(own, true)).status).toBe(200);
      const before = bytes(settingsFile);
      expect(before).not.toBeNull();

      expectOwnWindowRefusal(await postSetting(origin(), false));
      expect(isLocalModelEditingEnabled()).toBe(true);
      expect(bytes(settingsFile)).toBe(before);
    },
  );

  it("a text/plain POST with no body from Tandem's own page is 400 and writes nothing", async () => {
    await boot();
    const res = await send(port, API_MODELS_LOCAL_SETTINGS, {
      origin: own,
      contentType: "text/plain",
    });
    expect(res.status).toBe(400);
    expect(res.json?.code).not.toBe(ERROR_CODE_OWN_WINDOW_ONLY);
    expect(bytes(settingsFile)).toBeNull();
    expect(isLocalModelEditingEnabled()).toBe(false);
  });

  it("the allowance admits exactly its origin on the settings route, and nothing near it", async () => {
    await boot({ allowance: VITE_DEV_ORIGIN });
    for (const origin of ["http://127.0.0.1:5174", "http://127.0.0.1:51730", E2E_VITE_ORIGIN]) {
      expectOwnWindowRefusal(await postSetting(origin, true));
    }
    expect(isLocalModelEditingEnabled()).toBe(false);
    const res = await postSetting(VITE_DEV_ORIGIN, true);
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ editing: true, persisted: true });
  });

  it("with no allowance the Vite dev and E2E origins are refused on both routes", async () => {
    await boot();
    for (const origin of [VITE_DEV_ORIGIN, E2E_VITE_ORIGIN]) {
      expectOwnWindowRefusal(await postSetting(origin, true));
      expectOwnWindowRefusal(
        await send(port, API_MODELS, {
          origin,
          contentType: JSON_CT,
          body: modelsBody(fileWith(localModel)),
        }),
      );
    }
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("the refusal is readable by an allowlisted foreign origin and carries no grant for any other (Critical Rule 8)", async () => {
    await boot();
    const dev = await postSetting(VITE_DEV_ORIGIN, true);
    expectOwnWindowRefusal(dev);
    // The shared CORS allowlist still lets a 127.0.0.1 page READ the refusal,
    // which is how the dev client learns why.
    expect(dev.headers["access-control-allow-origin"]).toBe(VITE_DEV_ORIGIN);
    for (const origin of ["null", "https://evil.example", `http://localhost:${port}`]) {
      const res = await postSetting(origin, true);
      expectOwnWindowRefusal(res);
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    }
  });

  it("dark through the registrar: 404 from an accepted origin, 403 from another, nothing read or written", async () => {
    await boot({ live: false });
    fs.writeFileSync(settingsFile, '{"version":1,"editing":true}\n', "utf8");
    const before = bytes(settingsFile);
    expect((await postSetting(own, false)).status).toBe(404);
    expectOwnWindowRefusal(await postSetting("http://127.0.0.1:8080", false));
    expect(bytes(settingsFile)).toBe(before);
    expect(isLocalModelEditingEnabled()).toBe(false);
  });

  it("reads are own-window only (#1123 item 31): both GETs refuse a foreign allowlisted origin, and one with no Origin and no Sec-Fetch-Site", async () => {
    await boot();
    await postSetting(own, true);
    await send(port, API_MODELS, {
      origin: own,
      contentType: JSON_CT,
      body: modelsBody(fileWith(localModel)),
    });
    for (const origin of ["http://127.0.0.1:8080", undefined]) {
      const settings = await send(port, API_MODELS_LOCAL_SETTINGS, { method: "GET", origin });
      expectOwnWindowRefusal(settings);
      const models = await send(port, API_MODELS, { method: "GET", origin });
      expectOwnWindowRefusal(models);
      expect(models.text).not.toContain(localModel.endpoint);
      expect(models.text).not.toContain(localModel.modelId);
    }
  });

  it.each([
    ["the page this server serves (npm-shaped)", () => ({ origin: own }), {}],
    ["a same-origin request with no Origin", () => ({ secFetchSite: "same-origin" }), {}],
    [
      "the desktop WebView on a sidecar",
      () => ({ origin: `http://${TAURI_HOSTNAME}` }),
      { desktop: true },
    ],
    [
      "the development allowance",
      () => ({ origin: VITE_DEV_ORIGIN }),
      { allowance: VITE_DEV_ORIGIN },
    ],
  ] as Array<[string, () => Partial<SendOpts>, { desktop?: boolean; allowance?: string }]>)(
    "both GETs answer %s (#1123 item 31)",
    async (_label, headers, bootOpts) => {
      await boot(bootOpts);
      await postSetting(own, true);
      await send(port, API_MODELS, {
        origin: own,
        contentType: JSON_CT,
        body: modelsBody(fileWith(localModel)),
      });
      const settings = await send(port, API_MODELS_LOCAL_SETTINGS, {
        method: "GET",
        ...headers(),
      });
      expect(settings.status, settings.text).toBe(200);
      expect(settings.json).toEqual({ editing: true });
      const models = await send(port, API_MODELS, { method: "GET", ...headers() });
      expect(models.status, models.text).toBe(200);
      expect(models.json).toEqual({ file: getCachedModelsFile(), etag: getModelsEtag() });
    },
  );

  it.each([
    ["http", `http://${TAURI_HOSTNAME}`],
    ["https", `https://${TAURI_HOSTNAME}`],
    ["tauri://", TAURI_LINUX_ORIGIN],
  ])(
    "an npm-shaped server refuses the desktop WebView's origin (%s) on both GETs (#1123 item 31)",
    async (_label, origin) => {
      await boot({ desktop: false });
      await postSetting(own, true);
      await send(port, API_MODELS, {
        origin: own,
        contentType: JSON_CT,
        body: modelsBody(fileWith(localModel)),
      });
      for (const route of [API_MODELS_LOCAL_SETTINGS, API_MODELS]) {
        const res = await send(port, route, { method: "GET", origin });
        expectOwnWindowRefusal(res);
        expect(res.text).not.toContain(localModel.endpoint);
      }
    },
  );

  it("a cross-site Sec-Fetch-Site with no Origin is refused on both GETs", async () => {
    await boot();
    for (const route of [API_MODELS_LOCAL_SETTINGS, API_MODELS]) {
      expectOwnWindowRefusal(await send(port, route, { method: "GET", secFetchSite: "same-site" }));
    }
  });

  it("a refused read, then a save from Tandem's own window with the empty ifMatch the client sends after a failed load: 409 MODELS_STALE, models.json unchanged (documents the client, not a guard)", async () => {
    await boot();
    await send(port, API_MODELS, {
      origin: own,
      contentType: JSON_CT,
      body: modelsBody(fileWith(localModel)),
    });
    const before = bytes(modelsFile);
    expect(before).not.toBeNull();
    expectOwnWindowRefusal(await send(port, API_MODELS, { method: "GET" }));
    const save = await send(port, API_MODELS, {
      origin: own,
      contentType: JSON_CT,
      body: JSON.stringify({
        file: fileWith({ ...localModel, endpoint: "http://127.0.0.1:9999" }),
        ifMatch: "",
      }),
    });
    expect(save.status, save.text).toBe(409);
    expect(save.json?.code).toBe(ERROR_CODE_MODELS_STALE);
    expect(bytes(modelsFile)).toBe(before);
  });

  it("POST and DELETE /api/models/secrets/:ref are covered (#2778): refused from another loopback port, the desktop origin off the sidecar, and with no Origin", async () => {
    await boot();
    const url = "/api/models/secrets/ref-1";
    const keysFile = path.join(dir, MODEL_KEYS_FILE_NAME);
    const save = (origin: string | undefined) =>
      send(port, url, {
        origin,
        contentType: JSON_CT,
        body: JSON.stringify({ secret: "sk-test", endpoint: localModel.endpoint }),
      });
    expect((await save(own)).status).toBe(204);
    const before = bytes(keysFile);
    expect(before).toContain("sk-test");
    for (const origin of ["http://127.0.0.1:8080", `http://${TAURI_HOSTNAME}`, undefined]) {
      expectOwnWindowRefusal(await save(origin));
      expectOwnWindowRefusal(await send(port, url, { method: "DELETE", origin }));
    }
    expect(bytes(keysFile)).toBe(before);
    const removed = await send(port, url, { method: "DELETE", origin: own });
    expect(removed.json).toEqual({ existed: true });
    expect(bytes(keysFile)).not.toContain("sk-test");
  });
});

// A real ::1 listener is not attempted here (a CI runner may have no IPv6); the
// bound-address rule is pinned on the policy in own-window.test.ts.
describe("the bound port is the one actually listened on (#2404)", () => {
  let server: Server;
  let port: number;

  beforeAll(async () => {
    vi.stubEnv("TANDEM_MODELS_DEV_ORIGIN", undefined as never);
    vi.spyOn(console, "error").mockImplementation(() => {});
    port = await allocPort();
    server = await startMcpServerHttp(port, "127.0.0.1");
  });

  afterAll(async () => {
    await close(server);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("http://127.0.0.1:0 and a bare http://127.0.0.1 are never Tandem's own origin", async () => {
    for (const origin of ["http://127.0.0.1:0", "http://127.0.0.1", "http://127.0.0.1:80"]) {
      expectOwnWindowRefusal(
        await send(port, API_MODELS_LOCAL_SETTINGS, {
          origin,
          contentType: JSON_CT,
          body: '{"editing":true}',
        }),
      );
    }
  });
});
