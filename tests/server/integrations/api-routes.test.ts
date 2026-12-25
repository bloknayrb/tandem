import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  _resetApplyGateForTests,
  _resetInstallGateForTests,
  API_INTEGRATIONS,
  API_INTEGRATIONS_APPLY,
  API_INTEGRATIONS_CLAUDE_CLI_STATUS,
  API_INTEGRATIONS_EXISTING,
  API_INTEGRATIONS_FIRST_RUN,
  API_INTEGRATIONS_INSTALL_CLAUDE_CODE,
  API_INTEGRATIONS_OPENCODE_CLI_STATUS,
  API_INTEGRATIONS_SECRET,
  API_INTEGRATIONS_WALKTHROUGH_CONFIRM,
  type IntegrationsRoutesDeps,
  registerIntegrationsRoutes,
  TANDEM_CLAUDE_DECISION_MS,
} from "../../../src/server/integrations/api-routes.js";
import {
  _resetSkillRefreshErrorForTests,
  getSkillRefreshError,
  MAX_CONFIG_BYTES,
  type SkillInstallResult,
} from "../../../src/server/integrations/apply.js";
import type { ExistingMcpInstall } from "../../../src/server/integrations/existing-config.js";
import {
  ClaudeInstallError,
  UnsupportedPlatformError,
} from "../../../src/server/integrations/install-claude-cli.js";
import {
  createKeychain,
  type KeychainBackend,
  KeychainUnavailableError,
} from "../../../src/server/integrations/keychain.js";
import {
  emptyIntegrationsFile,
  INTEGRATIONS_SCHEMA_VERSION,
} from "../../../src/server/integrations/schema.js";
import {
  _resetBootSweepForTests,
  markBootSweepSettled,
} from "../../../src/server/integrations/stale-entry-nudge.js";
import { createIntegrationsStore } from "../../../src/server/integrations/storage.js";
import {
  TANDEM_ALLOW_UNAUTHENTICATED_LAN_ENV,
  TANDEM_DISABLE_FIRST_RUN_WIZARD_ENV,
  TAURI_HOSTNAME,
} from "../../../src/shared/constants.js";
import { codexEntryLines } from "../../../src/shared/integrations/codex-entry-lines.js";
import {
  ERROR_CODE_APPLY_IN_PROGRESS,
  ERROR_CODE_BAD_ORIGIN,
  ERROR_CODE_CONFIG_MALFORMED,
  ERROR_CODE_CONFIG_TOO_LARGE,
  ERROR_CODE_INSTALL_FAILED,
  ERROR_CODE_INSTALL_IN_PROGRESS,
  ERROR_CODE_INVALID_APPLY_REQUEST,
  ERROR_CODE_INVALID_PERSISTED_FILE,
  ERROR_CODE_PATH_REJECTED,
  ERROR_CODE_SECRET_MISSING,
  ERROR_CODE_UNSUPPORTED_PLATFORM,
  ERROR_CODE_WALKTHROUGH_NOT_PENDING,
  ERROR_CODE_WALKTHROUGH_VERSION_MISMATCH,
} from "../../../src/shared/integrations/contract.js";
import { useEnvOverride, withEnvOverride } from "../../helpers/env-override.js";

/** No-op pass-through used for the `mw` parameter (DNS-rebinding middleware is not in scope). */
const passthrough = (_req: Request, _res: Response, next: NextFunction) => next();

function makeApp(deps: IntegrationsRoutesDeps): Express {
  const app = express();
  app.use(express.json());
  // `mw` is a no-op for unit tests — we test handler logic,
  // not the security middleware (covered in api-routes.spec for the main server).
  registerIntegrationsRoutes(app, passthrough, deps);
  return app;
}

/**
 * Build an Express app whose request `req.socket.remoteAddress` is
 * overridden to the given value before our routes see it. Used to test
 * the LAN-fail-closed branch — the test client always connects via
 * 127.0.0.1, so we have to spoof remoteAddress at the middleware layer.
 */
function makeAppWithRemoteAddress(deps: IntegrationsRoutesDeps, addr: string): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    Object.defineProperty(req.socket, "remoteAddress", {
      value: addr,
      configurable: true,
    });
    next();
  });
  registerIntegrationsRoutes(app, passthrough, deps);
  return app;
}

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

async function request(
  app: Express,
  method: "GET" | "POST" | "DELETE",
  url: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
  // biome-ignore lint/suspicious/noExplicitAny: response shape varies per route; tests assert on ad-hoc properties
): Promise<{ status: number; body: any }> {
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
        // Default Origin to the Tauri WebView so every mutating route passes
        // the CSRF allowlist by default — tests that want to exercise the
        // bad-origin branch override via `extraHeaders`.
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

/** Origin header that satisfies the apply endpoint's CSRF check. The
 * `request()` helper above injects this by default — this constant is kept
 * for tests that pass it explicitly for clarity. */
const TAURI_ORIGIN = { Origin: `http://${TAURI_HOSTNAME}` };

describe("integrations API routes", () => {
  let tmpDir: string;
  let deps: IntegrationsRoutesDeps;
  let backend: ReturnType<typeof memoryBackend>;
  // The real `installSkill()` writes under the REAL home directory and the
  // route deliberately accepts no `homeOverride`, so every app built from
  // `deps` gets this spy. Without it the apply tests below rewrote the
  // operator's `~/.claude/skills/tandem/SKILL.md` on every run.
  let installSkillSpy: ReturnType<typeof vi.fn<() => Promise<SkillInstallResult>>>;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tandem-int-api-"));
    backend = memoryBackend();
    installSkillSpy = vi.fn(async (): Promise<SkillInstallResult> => ({ written: true }));
    deps = {
      installSkill: installSkillSpy,
      store: createIntegrationsStore(tmpDir),
      keychain: createKeychain(backend),
      ownWindow: { classify: () => null },
      readExisting: async () =>
        [
          {
            target: { kind: "claude-code", label: "Claude Code", configPath: "/tmp/.claude.json" },
            status: "ok",
            tandemEntry: { type: "http", url: "http://127.0.0.1:3479/mcp" },
          },
        ] satisfies ExistingMcpInstall[],
      serverVersion: "0.0.0-test",
    };
  });

  afterEach(async () => {
    _resetSkillRefreshErrorForTests();
    if (tmpDir) await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  describe("path disclosure on the two ungated GETs (#1294)", () => {
    const HOME_CONFIG = "/home/alice/.claude.json";

    function depsWithPaths(): IntegrationsRoutesDeps {
      return {
        ...deps,
        readExisting: async () =>
          [
            {
              target: { kind: "claude-code", label: "Claude Code", configPath: HOME_CONFIG },
              status: "error",
              errorMessage: `EACCES: permission denied, open '${HOME_CONFIG}'`,
            },
          ] satisfies ExistingMcpInstall[],
      };
    }

    // The install Tandem itself writes: apply.ts's buildMcpEntries stores an
    // absolute node binary and an absolute dist/channel/index.js. The fixture
    // above carries NO entries, which is exactly why its assertion passed while
    // `tandemEntry` / `channelEntry` still went out raw.
    const NODE_BIN = "/home/alice/.nvm/versions/node/v22.11.0/bin/node";
    const CHANNEL_JS =
      "/home/alice/.npm-global/lib/node_modules/tandem-editor/dist/channel/index.js";

    function depsWithEntries(): IntegrationsRoutesDeps {
      return {
        ...deps,
        readExisting: async () =>
          [
            {
              target: { kind: "claude-code", label: "Claude Code", configPath: HOME_CONFIG },
              status: "ok",
              tandemEntry: { command: NODE_BIN, args: [CHANNEL_JS] },
              tandemValidation: {
                status: "invalid-args",
                reason: `npx args must be [...]; got ${JSON.stringify([CHANNEL_JS])}`,
              },
              channelEntry: { command: NODE_BIN, args: [CHANNEL_JS] },
              channelValidation: { status: "valid" },
            },
          ] satisfies ExistingMcpInstall[],
      };
    }

    it("basenames the surfaced MCP entries' command/args for a LAN caller", async () => {
      const app = makeAppWithRemoteAddress(depsWithEntries(), "192.168.1.50");
      const res = await request(app, "GET", API_INTEGRATIONS_EXISTING);
      const body = JSON.stringify(res.body);

      expect(res.status).toBe(200);
      expect(body).not.toContain("alice");
      expect(body).not.toContain(NODE_BIN);
      expect(body).not.toContain(CHANNEL_JS);
      expect(body).not.toContain("dist/channel");
      // The shape the wizard branches on survives, basenamed.
      expect(res.body.installs[0].channelEntry).toEqual({ command: "node", args: ["index.js"] });
      expect(res.body.installs[0].tandemValidation.status).toBe("invalid-args");
    });

    it("does not re-export config keys the entry type does not declare", async () => {
      // `extractEntry` CASTS an arbitrary `mcpServers.<name>` object to McpEntry
      // after stripping env/headers only, so a hand-edited config can carry any
      // key at all — and `cwd` is an absolute path by nature. The scrub rebuilds
      // from an allowlist precisely so a key nobody anticipated cannot ride out.
      const app = makeAppWithRemoteAddress(
        {
          ...deps,
          readExisting: async () => [
            {
              target: { kind: "claude-code", label: "Claude Code", configPath: HOME_CONFIG },
              status: "ok",
              tandemEntry: {
                command: NODE_BIN,
                args: [CHANNEL_JS],
                cwd: "/home/alice/projects/acquisition",
              },
            } as unknown as ExistingMcpInstall,
          ],
        },
        "192.168.1.50",
      );
      const res = await request(app, "GET", API_INTEGRATIONS_EXISTING);
      expect(JSON.stringify(res.body)).not.toContain("alice");
      expect(res.body.installs[0].tandemEntry).toEqual({ command: "node", args: ["index.js"] });
    });

    it("still returns the real entry paths to a loopback caller", async () => {
      // Positive control on the same sample: without it the absence assertions
      // above also pass against a handler that dropped the entries entirely.
      const app = makeAppWithRemoteAddress(depsWithEntries(), "127.0.0.1");
      const res = await request(app, "GET", API_INTEGRATIONS_EXISTING);
      const body = JSON.stringify(res.body);
      expect(body).toContain(NODE_BIN);
      expect(body).toContain(CHANNEL_JS);
    });

    it(`basenames configPath and drops the raw error for a LAN caller on ${API_INTEGRATIONS_EXISTING}`, async () => {
      const app = makeAppWithRemoteAddress(depsWithPaths(), "192.168.1.50");
      const res = await request(app, "GET", API_INTEGRATIONS_EXISTING);
      const body = JSON.stringify(res.body);

      expect(res.status).toBe(200);
      // The username is the disclosure; the raw readFile message carries it too.
      expect(body).not.toContain("alice");
      expect(body).not.toContain(HOME_CONFIG);
      // `status` still carries the actionable signal, so nothing usable is lost.
      expect(body).toContain('"status":"error"');
    });

    it("still returns the real path to a loopback caller", async () => {
      // Positive control on the same sample. Without it the assertion above
      // also passes against a route that returns an empty array, or one whose
      // field was renamed — neither of which is the fix.
      const app = makeAppWithRemoteAddress(depsWithPaths(), "127.0.0.1");
      const res = await request(app, "GET", API_INTEGRATIONS_EXISTING);
      expect(JSON.stringify(res.body)).toContain(HOME_CONFIG);
    });

    // #1558 — the `url` field is the fourth thing on these two responses that
    // was not scrubbed. Its own docblock asserted it was "a loopback http URL
    // by construction"; `extractEntry` casts whatever the user's config file
    // held, so it is nothing of the sort.
    const CREDENTIALED_URL = "http://user:s3cr3t@example.internal/mcp";

    function depsWithCredentialedUrl(): IntegrationsRoutesDeps {
      return {
        ...deps,
        readExisting: async () =>
          [
            {
              target: { kind: "claude-code", label: "Claude Code", configPath: HOME_CONFIG },
              status: "ok",
              tandemEntry: { type: "http", url: CREDENTIALED_URL },
              tandemValidation: {
                status: "invalid-url",
                reason: `url must be loopback http; got ${CREDENTIALED_URL}`,
              },
            },
          ] satisfies ExistingMcpInstall[],
      };
    }

    it("reduces a surfaced entry url to its authority for a LAN caller", async () => {
      const app = makeAppWithRemoteAddress(depsWithCredentialedUrl(), "192.168.1.50");
      const res = await request(app, "GET", API_INTEGRATIONS_EXISTING);
      const body = JSON.stringify(res.body);

      expect(res.status).toBe(200);
      expect(body).not.toContain("s3cr3t");
      expect(body).not.toContain(CREDENTIALED_URL);
      // Positive control, per this suite's rule: an absence assertion alone
      // also passes against a handler that 500s or returns `installs: []`.
      // `toEqual` pins that the entry survived AND that the authority — the one
      // part a caller can act on — is what came back. The canned `invalid-url`
      // reason names no host, so this is the only remaining signal that the
      // entry points off-box at all.
      expect(res.body.installs[0].tandemEntry).toEqual({
        type: "http",
        url: "http://example.internal",
      });
      expect(res.body.installs[0].tandemValidation.status).toBe("invalid-url");
    });

    it("still returns the whole entry url to a loopback caller", async () => {
      // Positive control on the same fixture. It also records the reason the
      // scrub is per-caller rather than unconditional: `scrubValidation` runs
      // only on the LAN branch, so a loopback caller receives the same string
      // one field over regardless.
      const app = makeAppWithRemoteAddress(depsWithCredentialedUrl(), "127.0.0.1");
      const res = await request(app, "GET", API_INTEGRATIONS_EXISTING);
      expect(res.body.installs[0].tandemEntry).toEqual({
        type: "http",
        url: CREDENTIALED_URL,
      });
      expect(JSON.stringify(res.body)).toContain(CREDENTIALED_URL);
      // This line pins the ROUTE layer, not the helper. `scrubExistingInstalls`
      // early-returns for a loopback caller, and that early return is the only
      // thing keeping `scrubValidation` — which has no loopback check of its own
      // — off a local response. Delete it and every other assertion in this file
      // still passes, because the helpers all reduce correctly; only the raw
      // `reason` shows that the whole install went through unscrubbed.
      expect(res.body.installs[0].tandemValidation.reason).toBe(
        `url must be loopback http; got ${CREDENTIALED_URL}`,
      );
    });

    it("does not re-export an allowlisted key whose value was never type-checked", async () => {
      // #1558, found in review of the fix above. `type` sat on the same
      // four-key allowlist as `url`, but was copied on an `!== undefined` test
      // alone — so an allowlisted key carried arbitrary cast content out to a
      // LAN caller exactly as the un-allowlisted ones would have. An allowlist
      // only helps when every key on it is also type-checked.
      const app = makeAppWithRemoteAddress(
        {
          ...deps,
          readExisting: async () => [
            {
              target: { kind: "claude-code", label: "Claude Code", configPath: HOME_CONFIG },
              status: "ok",
              tandemEntry: {
                type: { cwd: "/home/alice/projects/acquisition", token: "SEKRIT" },
                command: NODE_BIN,
              },
            } as unknown as ExistingMcpInstall,
          ],
        },
        "192.168.1.50",
      );
      const res = await request(app, "GET", API_INTEGRATIONS_EXISTING);
      const body = JSON.stringify(res.body);

      expect(res.status).toBe(200);
      expect(body).not.toContain("alice");
      expect(body).not.toContain("SEKRIT");
      // Positive control: the entry survives, minus the key that could not be
      // narrowed to the one literal `McpEntry.type` declares.
      expect(res.body.installs[0].tandemEntry).toEqual({ command: "node" });
    });

    it("keeps a well-formed type on a LAN response", async () => {
      // The other half of the narrowing: `type: "http"` is what
      // `validateTandemEntry` reads, so dropping it wholesale would be a scrub
      // that removed a field no caller could have been harmed by.
      const app = makeAppWithRemoteAddress(depsWithCredentialedUrl(), "192.168.1.50");
      const res = await request(app, "GET", API_INTEGRATIONS_EXISTING);
      expect(res.body.installs[0].tandemEntry.type).toBe("http");
    });

    it("preserves args arity when an element is not a string", async () => {
      // `extractEntry` casts, so an `args` element can be any JSON value — and
      // an object embedding paths must not be serialized as-is. Substituted,
      // not dropped: the emitted array keeps the length of the one in the
      // config file, so a consumer of this response that counts arguments is
      // not handed an undercount — a number that is wrong rather than withheld.
      const app = makeAppWithRemoteAddress(
        {
          ...deps,
          readExisting: async () => [
            {
              target: { kind: "claude-code", label: "Claude Code", configPath: HOME_CONFIG },
              status: "ok",
              tandemEntry: {
                command: NODE_BIN,
                args: [CHANNEL_JS, { cwd: "/home/alice/projects/acquisition" }, 7],
              },
            } as unknown as ExistingMcpInstall,
          ],
        },
        "192.168.1.50",
      );
      const res = await request(app, "GET", API_INTEGRATIONS_EXISTING);
      expect(JSON.stringify(res.body)).not.toContain("alice");
      expect(res.body.installs[0].tandemEntry).toEqual({
        command: "node",
        args: ["index.js", "[non-string]", "[non-string]"],
      });
      expect(res.body.installs[0].tandemEntry.args).toHaveLength(3);
    });

    it(`reduces url and basenames nodeBinary for a LAN caller on ${API_INTEGRATIONS}`, async () => {
      // The sibling route. Its non-loopback branch is a SPREAD that rewrote
      // only configPath and workingDirectory, so `url` rode out whole — and
      // `LoopbackUrl` constrains protocol/username/password/hostname only, so a
      // token in the query validates on the way in and persists.
      await deps.store.write({
        schemaVersion: INTEGRATIONS_SCHEMA_VERSION,
        integrations: [
          {
            id: "cc",
            label: "Claude Code",
            kind: "claude-code",
            configPath: HOME_CONFIG,
            transport: "http",
            url: "http://127.0.0.1:3479/mcp?token=SEKRIT",
          },
          {
            id: "cd",
            label: "Claude Desktop",
            kind: "claude-desktop",
            configPath: HOME_CONFIG,
            transport: "stdio",
            nodeBinary: NODE_BIN,
          },
        ],
      });

      const lan = await request(
        makeAppWithRemoteAddress(deps, "192.168.1.50"),
        "GET",
        API_INTEGRATIONS,
      );
      expect(lan.status).toBe(200);
      const lanBody = JSON.stringify(lan.body);
      expect(lanBody).not.toContain("SEKRIT");
      expect(lanBody).not.toContain("alice");
      expect(lanBody).not.toContain(NODE_BIN);
      // Positive assertions on the LAN response, not absence alone: the fields
      // survive in reduced form, so the row still renders.
      expect(lan.body.integrations[0].url).toBe("http://127.0.0.1:3479");
      expect(lan.body.integrations[1].nodeBinary).toBe("node");

      // Loopback control on the same fixture.
      const local = await request(
        makeAppWithRemoteAddress(deps, "127.0.0.1"),
        "GET",
        API_INTEGRATIONS,
      );
      expect(local.body.integrations[0].url).toBe("http://127.0.0.1:3479/mcp?token=SEKRIT");
      expect(local.body.integrations[1].nodeBinary).toBe(NODE_BIN);
    });

    it(`drops an unparseable url rather than spreading it through on ${API_INTEGRATIONS}`, async () => {
      // The asymmetry this route's comment records, pinned. `scrubMcpEntry`
      // uses `urlField`, which contributes NOTHING when the scrub has no
      // authority to emit; this handler cannot, because it sits on a spread
      // that has already placed `url` and an empty object cannot delete a key.
      // It assigns the key unconditionally instead and lets `JSON.stringify`
      // drop the undefined. Swap in `urlField` here and the raw value comes
      // straight back out of the spread.
      //
      // `store.read()` validates through `IntegrationsFileSchema`, so an
      // unparseable url cannot reach this handler from disk today — hence the
      // stubbed read. That is a reason to keep the branch correct, not a reason
      // to leave it unexercised.
      const stored = {
        schemaVersion: INTEGRATIONS_SCHEMA_VERSION,
        integrations: [
          {
            id: "cc",
            label: "Claude Code",
            kind: "claude-code",
            configPath: HOME_CONFIG,
            transport: "http",
            url: "not a url at all: /home/alice/projects/acquisition",
          },
        ],
      };
      const app = makeAppWithRemoteAddress(
        { ...deps, store: { ...deps.store, read: async () => stored } } as IntegrationsRoutesDeps,
        "192.168.1.50",
      );
      const res = await request(app, "GET", API_INTEGRATIONS);

      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).not.toContain("alice");
      // Positive control: the entry survives, minus the field that could not be
      // reduced to an authority.
      expect(res.body.integrations[0].label).toBe("Claude Code");
      expect(res.body.integrations[0]).not.toHaveProperty("url");
    });

    it(`basenames configPath and workingDirectory for a LAN caller on ${API_INTEGRATIONS}`, async () => {
      // This route is the one #1294 names alongside /existing and that the
      // first pass at this work dropped: its handler took `_req` and returned
      // the stored file verbatim, and every claude-code / claude-desktop entry
      // carries configPath as an AbsolutePath.
      await deps.store.write({
        schemaVersion: INTEGRATIONS_SCHEMA_VERSION,
        integrations: [
          {
            id: "cc",
            label: "Claude Code",
            kind: "claude-code",
            configPath: HOME_CONFIG,
            transport: "http",
            url: "http://127.0.0.1:3479/mcp",
            workingDirectory: "/home/alice/projects/secret-merger",
          },
        ],
      });

      const lan = await request(
        makeAppWithRemoteAddress(deps, "192.168.1.50"),
        "GET",
        API_INTEGRATIONS,
      );
      const lanBody = JSON.stringify(lan.body);
      expect(lan.status).toBe(200);
      expect(lanBody).not.toContain("alice");
      expect(lanBody).not.toContain("/home/alice/projects");
      // NOTE: the basename itself survives — `workingDirectory` becomes
      // "secret-merger". That is the documented accepted residual on
      // scrubPathForCaller: a basename can be sensitive, but matching the
      // existing read-side convention exactly is what stops twins drifting.
      // Asserting the basename were gone would be asserting a behaviour the
      // helper deliberately does not have.
      // Non-path fields must survive — the wizard still needs to render the row.
      expect(lanBody).toContain('"label":"Claude Code"');

      const local = await request(
        makeAppWithRemoteAddress(deps, "127.0.0.1"),
        "GET",
        API_INTEGRATIONS,
      );
      expect(JSON.stringify(local.body)).toContain(HOME_CONFIG);
    });
  });

  describe(`GET ${API_INTEGRATIONS_EXISTING}`, () => {
    it("returns the existing-installs array", async () => {
      const app = makeApp(deps);
      const res = await request(app, "GET", API_INTEGRATIONS_EXISTING);
      expect(res.status).toBe(200);
      expect((res.body as { installs: unknown[] }).installs).toHaveLength(1);
    });

    it("returns 500 when the detector throws", async () => {
      deps.readExisting = async () => {
        throw new Error("simulated FS failure");
      };
      const app = makeApp(deps);
      const res = await request(app, "GET", API_INTEGRATIONS_EXISTING);
      expect(res.status).toBe(500);
    });
  });

  describe(`GET ${API_INTEGRATIONS}`, () => {
    it("returns the empty file when nothing has been written", async () => {
      const app = makeApp(deps);
      const res = await request(app, "GET", API_INTEGRATIONS);
      expect(res.status).toBe(200);
      expect(res.body).toEqual(emptyIntegrationsFile());
    });

    it("round-trips a written file", async () => {
      await deps.store.write({
        schemaVersion: INTEGRATIONS_SCHEMA_VERSION,
        integrations: [
          {
            kind: "claude-code",
            id: "cc-1",
            label: "Claude Code",
            configPath: "/home/user/.claude.json",
            transport: "http",
            url: "http://127.0.0.1:3479",
          },
        ],
      });
      const app = makeApp(deps);
      const res = await request(app, "GET", API_INTEGRATIONS);
      expect(res.status).toBe(200);
      expect((res.body as { integrations: Array<{ id: string }> }).integrations[0].id).toBe("cc-1");
    });
  });

  describe(`POST ${API_INTEGRATIONS}`, () => {
    it("rejects an invalid integrations file with 400", async () => {
      const app = makeApp(deps);
      const res = await request(app, "POST", API_INTEGRATIONS, {
        schemaVersion: 1, // wrong (current is 3)
        integrations: [],
      });
      expect(res.status).toBe(400);
      expect((res.body as { code?: string }).code).toBe("INVALID_INTEGRATIONS_FILE");
    });

    it("writes a valid integrations file and returns 200 with ids + nonce", async () => {
      const app = makeApp(deps);
      const file = {
        schemaVersion: INTEGRATIONS_SCHEMA_VERSION,
        integrations: [
          {
            kind: "claude-code",
            id: "cc-1",
            label: "Claude Code",
            configPath: "/home/user/.claude.json",
            transport: "http",
            url: "http://127.0.0.1:3479",
          },
        ],
      };
      const res = await request(app, "POST", API_INTEGRATIONS, file);
      expect(res.status).toBe(200);
      // POST now returns the freshly-rotated nonce so the wizard can chain
      // persist→apply without a round-trip to GET /first-run-needed.
      expect(res.body).toMatchObject({ ok: true, ids: ["cc-1"] });
      expect(typeof res.body.confirmationNonce).toBe("string");
      const persisted = await deps.store.read();
      expect(persisted.integrations[0]?.id).toBe("cc-1");
    });

    it("accepts an other-mcp integration with http transport + url", async () => {
      const app = makeApp(deps);
      const file = {
        schemaVersion: INTEGRATIONS_SCHEMA_VERSION,
        integrations: [
          {
            kind: "other-mcp",
            id: "cursor-1",
            label: "Cursor",
            transport: "http",
            url: "http://127.0.0.1:3479",
            tokenSecretRef: "ref-1",
          },
        ],
      };
      const res = await request(app, "POST", API_INTEGRATIONS, file);
      expect(res.status).toBe(200);
    });

    it("rejects an other-mcp integration with http transport but no url", async () => {
      const app = makeApp(deps);
      const file = {
        schemaVersion: INTEGRATIONS_SCHEMA_VERSION,
        integrations: [
          {
            kind: "other-mcp",
            id: "x",
            label: "X",
            transport: "http",
          },
        ],
      };
      const res = await request(app, "POST", API_INTEGRATIONS, file);
      expect(res.status).toBe(400);
    });
  });

  describe(`POST/DELETE ${API_INTEGRATIONS_SECRET}`, () => {
    it("answers 400, not 500, when no JSON body arrives", async () => {
      const app = makeApp(deps);
      const res = await request(app, "POST", "/api/integrations/secrets/ref-1");
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("INVALID_SECRET");
    });

    it("stores a secret and returns 204", async () => {
      const app = makeApp(deps);
      const res = await request(app, "POST", "/api/integrations/secrets/ref-1", {
        secret: "shhh",
      });
      expect(res.status).toBe(204);
      expect(backend.entries.size).toBe(1);
    });

    it("rejects a missing/empty secret with 400", async () => {
      const app = makeApp(deps);
      const res = await request(app, "POST", "/api/integrations/secrets/ref-1", { secret: "" });
      expect(res.status).toBe(400);
      expect((res.body as { code?: string }).code).toBe("INVALID_SECRET");
    });

    it("rejects a non-string secret with 400", async () => {
      const app = makeApp(deps);
      const res = await request(app, "POST", "/api/integrations/secrets/ref-1", {
        secret: 123,
      });
      expect(res.status).toBe(400);
    });

    it("deletes a stored secret and reports existed=true", async () => {
      const app = makeApp(deps);
      await request(app, "POST", "/api/integrations/secrets/ref-1", { secret: "shhh" });
      const res = await request(app, "DELETE", "/api/integrations/secrets/ref-1");
      expect(res.status).toBe(200);
      expect((res.body as { existed: boolean }).existed).toBe(true);
    });

    it("delete on absent ref reports existed=false (not 404)", async () => {
      const app = makeApp(deps);
      const res = await request(app, "DELETE", "/api/integrations/secrets/ghost");
      expect(res.status).toBe(200);
      expect((res.body as { existed: boolean }).existed).toBe(false);
    });

    it("returns 503 with code KEYCHAIN_UNAVAILABLE when the backend is broken", async () => {
      const throwing: KeychainBackend = {
        get() {
          throw new KeychainUnavailableError(new Error("simulated"));
        },
        set() {
          throw new KeychainUnavailableError(new Error("simulated"));
        },
        delete() {
          throw new KeychainUnavailableError(new Error("simulated"));
        },
      };
      const app = makeApp({ ...deps, keychain: createKeychain(throwing) });
      const setRes = await request(app, "POST", "/api/integrations/secrets/ref-1", {
        secret: "shhh",
      });
      expect(setRes.status).toBe(503);
      expect((setRes.body as { code?: string }).code).toBe("KEYCHAIN_UNAVAILABLE");
      const delRes = await request(app, "DELETE", "/api/integrations/secrets/ref-1");
      expect(delRes.status).toBe(503);
      expect((delRes.body as { code?: string }).code).toBe("KEYCHAIN_UNAVAILABLE");
    });

    it("does NOT expose a GET handler — secrets never travel back to the client", async () => {
      const app = makeApp(deps);
      const res = await request(app, "GET", "/api/integrations/secrets/ref-1");
      // Express returns 404 for unregistered methods (the route exists for POST/DELETE only).
      expect(res.status).toBe(404);
    });
  });

  describe(`GET ${API_INTEGRATIONS_FIRST_RUN}`, () => {
    beforeEach(() => {
      _resetApplyGateForTests();
    });

    it("returns needed=true when both integrations.json is empty and no existing entry", async () => {
      deps.readExisting = async () => [];
      const app = makeApp(deps);
      const res = await request(app, "GET", API_INTEGRATIONS_FIRST_RUN);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ needed: true, serverVersion: "0.0.0-test" });
      expect(typeof (res.body as { confirmationNonce: string }).confirmationNonce).toBe("string");
    });

    it("returns needed=false when TANDEM_DISABLE_FIRST_RUN_WIZARD=1 (E2E harness flag)", async () => {
      deps.readExisting = async () => [];
      await withEnvOverride(TANDEM_DISABLE_FIRST_RUN_WIZARD_ENV, "1", async () => {
        const app = makeApp(deps);
        const res = await request(app, "GET", API_INTEGRATIONS_FIRST_RUN);
        expect(res.body).toMatchObject({ needed: false });
      });
    });

    it("returns needed=false when integrations.json has an entry", async () => {
      await deps.store.write({
        schemaVersion: INTEGRATIONS_SCHEMA_VERSION,
        integrations: [
          {
            kind: "claude-code",
            id: "cc-1",
            label: "Claude Code",
            configPath: "/home/user/.claude.json",
            transport: "http",
            url: "http://127.0.0.1:3479",
          },
        ],
      });
      deps.readExisting = async () => [];
      const app = makeApp(deps);
      const res = await request(app, "GET", API_INTEGRATIONS_FIRST_RUN);
      expect(res.body).toMatchObject({ needed: false });
    });

    // #1610 eleventh review: the nonce is read after the awaited config read,
    // so a persist that rotates it meanwhile is what the response carries.
    it("answers with the nonce as it stands after the config read", async () => {
      let rotated: string | undefined;
      const app = makeApp({
        ...deps,
        readExisting: async () => {
          const persist = await request(app, "POST", API_INTEGRATIONS, {
            schemaVersion: INTEGRATIONS_SCHEMA_VERSION,
            integrations: [],
          });
          rotated = persist.body.confirmationNonce;
          return [];
        },
      });
      const res = await request(app, "GET", API_INTEGRATIONS_FIRST_RUN);
      expect(typeof rotated).toBe("string");
      expect(res.body.confirmationNonce).toBe(rotated);
    });

    it("returns needed=false when an existing Tandem entry is detected", async () => {
      // readExisting default surfaces a tandemEntry → needed: false.
      const app = makeApp(deps);
      const res = await request(app, "GET", API_INTEGRATIONS_FIRST_RUN);
      expect(res.body).toMatchObject({ needed: false });
    });
  });

  // #1610 PR 2: which clients hold an entry an older Tandem wrote, for the
  // client's one-time "Review setup" nudge. Enum-only, and only once this
  // process's boot sweep has settled (it may be migrating the very entry).
  describe("staleEntryClients (#1610)", () => {
    const STALE_PIN = { kind: "stale", fields: ["npx-version"] } as const;
    const desktopNpx = (over: Partial<ExistingMcpInstall> = {}): ExistingMcpInstall => ({
      target: {
        kind: "claude-desktop",
        label: "Claude Desktop",
        configPath: "/home/alice/.config/Claude/claude_desktop_config.json",
      },
      status: "ok",
      tandemEntry: { command: "npx", args: ["-y", "tandem-editor@0.0.1", "mcp-stdio"] },
      tandemValidation: { status: "valid" },
      tandemCurrency: { kind: "stale", fields: ["npx-version"] },
      ...over,
    });
    const firstRun = async (
      installs: ExistingMcpInstall[],
      extra: Partial<IntegrationsRoutesDeps> = {},
    ) =>
      (
        await request(
          makeApp({ ...deps, readExisting: async () => installs, ...extra }),
          "GET",
          API_INTEGRATIONS_FIRST_RUN,
        )
      ).body;

    beforeEach(() => {
      _resetApplyGateForTests();
      markBootSweepSettled();
    });
    afterEach(() => _resetBootSweepForTests());

    it("names a client whose valid entry is stale, once the sweep has settled", async () => {
      const body = await firstRun([desktopNpx()]);
      expect(body).toMatchObject({ needed: false, staleEntryClients: ["claude-desktop"] });
      expect(body.staleEntryCheckPending).toBe(false);
    });

    it("says the check is pending, and names nothing, before the sweep settles", async () => {
      _resetBootSweepForTests();
      // Pending is reported whenever the wizard is not needed, saved or not.
      await deps.store.write({
        schemaVersion: INTEGRATIONS_SCHEMA_VERSION,
        integrations: [
          {
            kind: "claude-desktop",
            id: "cd-1",
            label: "Claude Desktop",
            configPath: desktopNpx().target.configPath,
            transport: "stdio",
          },
        ],
      });
      const body = await firstRun([desktopNpx()]);
      expect(body.staleEntryClients).toEqual([]);
      expect(body.staleEntryCheckPending).toBe(true);
    });

    it("reports pending with nothing saved when an entry is on disk", async () => {
      _resetBootSweepForTests();
      const body = await firstRun([desktopNpx()]);
      expect(body).toMatchObject({ needed: false, staleEntryClients: [] });
      expect(body.staleEntryCheckPending).toBe(true);
    });

    it("names nothing for a stale entry the wizard would skip (invalid)", async () => {
      const body = await firstRun([
        desktopNpx({ tandemValidation: { status: "invalid-url", reason: "x" } }),
      ]);
      expect(body.staleEntryClients).toEqual([]);
    });

    it("names nothing for a current or not-ours entry", async () => {
      const body = await firstRun([
        desktopNpx({ tandemCurrency: { kind: "current" } }),
        desktopNpx({ tandemCurrency: { kind: "not-ours" } }),
      ]);
      expect(body.staleEntryClients).toEqual([]);
    });

    it("counts a stale, valid channel entry too, and each client once", async () => {
      const body = await firstRun([
        desktopNpx(),
        desktopNpx({
          tandemCurrency: { kind: "current" },
          channelEntry: { command: "/usr/bin/node", args: ["/x/dist/channel/index.js"] },
          channelValidation: { status: "valid" },
          channelCurrency: { kind: "stale", fields: ["transport"] },
        }),
      ]);
      expect(body.staleEntryClients).toEqual(["claude-desktop"]);
    });

    it("names Claude Code for a stale direct-HTTP entry, but never for its npx entry (H2)", async () => {
      const cc = (tandemEntry: ExistingMcpInstall["tandemEntry"]): ExistingMcpInstall => ({
        target: {
          kind: "claude-code",
          label: "Claude Code",
          configPath: "/home/alice/.claude.json",
        },
        status: "ok",
        tandemEntry,
        tandemValidation: { status: "valid" },
        tandemCurrency: { kind: "stale", fields: ["transport"] },
      });
      expect(
        (await firstRun([cc({ type: "http", url: "http://127.0.0.1:3479/mcp" })]))
          .staleEntryClients,
      ).toEqual(["claude-code"]);
      // Tandem never wrote npx for Claude Code: adopting that entry is not a re-apply.
      expect(
        (await firstRun([cc({ command: "npx", args: ["-y", "tandem-editor", "mcp-stdio"] })]))
          .staleEntryClients,
      ).toEqual([]);
    });

    it("names nothing while the walkthrough is owed, or under the E2E kill switch", async () => {
      const walkthrough = { isPending: () => true, markConfirmed: async () => {} };
      expect((await firstRun([desktopNpx()], { walkthrough })).staleEntryClients).toEqual([]);
      await withEnvOverride(TANDEM_DISABLE_FIRST_RUN_WIZARD_ENV, "1", async () => {
        expect((await firstRun([desktopNpx()])).staleEntryClients).toEqual([]);
      });
    });

    // Second cloud review, item 1: a client the user turned off in the wizard
    // (its saved record is apply:"skip") is not named — Apply would not touch it.
    it("names nothing for a client whose saved record is apply:skip", async () => {
      const record = (apply: "skip" | "create", configPath: string) => ({
        kind: "claude-desktop" as const,
        id: "cd-1",
        label: "Claude Desktop",
        configPath,
        transport: "stdio" as const,
        apply,
      });
      const configPath = desktopNpx().target.configPath;
      const write = (r: ReturnType<typeof record>) =>
        deps.store.write({ schemaVersion: INTEGRATIONS_SCHEMA_VERSION, integrations: [r] });
      await write(record("skip", configPath));
      expect((await firstRun([desktopNpx()])).staleEntryClients).toEqual([]);
      // Matched the way the wizard matches: by kind and path, case folded.
      await write(record("skip", configPath.toUpperCase()));
      expect((await firstRun([desktopNpx()])).staleEntryClients).toEqual([]);
      await write(record("create", configPath));
      expect((await firstRun([desktopNpx()])).staleEntryClients).toEqual(["claude-desktop"]);
    });

    // Item 6: the wizard's cards and the toast read the same gate.
    it(`leaves the currency fields out of ${API_INTEGRATIONS_EXISTING} until the sweep settles`, async () => {
      const existing = async () =>
        (
          await request(
            makeApp({ ...deps, readExisting: async () => [desktopNpx()] }),
            "GET",
            API_INTEGRATIONS_EXISTING,
          )
        ).body.installs[0];
      _resetBootSweepForTests();
      const before = await existing();
      expect(before.tandemCurrency).toBeUndefined();
      expect(before.tandemValidation).toEqual({ status: "valid" });
      markBootSweepSettled();
      expect((await existing()).tandemCurrency).toEqual(STALE_PIN);
    });

    // Fourth cloud review, item 1: the sweep state is read ONCE, before the
    // configs. A sweep that settles during the read must not let the old read
    // through (it may be the very entry the sweep just migrated).
    it("names nothing, and strips currency, when the sweep settles during the read", async () => {
      _resetBootSweepForTests();
      const settlingRead = async () => {
        markBootSweepSettled();
        return [desktopNpx()];
      };
      await deps.store.write({ schemaVersion: INTEGRATIONS_SCHEMA_VERSION, integrations: [] });
      const body = await firstRun([], { readExisting: settlingRead });
      expect(body.staleEntryClients).toEqual([]);
      _resetBootSweepForTests();
      const existing = await request(
        makeApp({ ...deps, readExisting: settlingRead }),
        "GET",
        API_INTEGRATIONS_EXISTING,
      );
      expect(existing.body.installs[0].tandemCurrency).toBeUndefined();
    });

    // Item 8: while pending it names nothing anyway, so a re-check from a user
    // with something saved costs no config parse.
    it("does not read the client configs while pending when something is saved", async () => {
      _resetBootSweepForTests();
      await deps.store.write({
        schemaVersion: INTEGRATIONS_SCHEMA_VERSION,
        integrations: [
          {
            kind: "claude-desktop",
            id: "cd-1",
            label: "Claude Desktop",
            configPath: desktopNpx().target.configPath,
            transport: "stdio",
          },
        ],
      });
      const readExisting = vi.fn(async () => [desktopNpx()]);
      const body = await firstRun([], { readExisting });
      expect(body).toMatchObject({ needed: false, staleEntryCheckPending: true });
      expect(readExisting).not.toHaveBeenCalled();
    });

    // Sixth cloud review, item 1 (reverting the fifth's item 3): a user with
    // nothing saved but a Tandem entry on disk (an older Tandem's setup) is not
    // `needed`, so the first-run wizard does not cover them: they get re-checks.
    it("reports pending to a user with nothing saved but an entry on disk", async () => {
      _resetBootSweepForTests();
      await deps.store.write({ schemaVersion: INTEGRATIONS_SCHEMA_VERSION, integrations: [] });
      const body = await firstRun([desktopNpx()]);
      expect(body).toMatchObject({ needed: false, staleEntryCheckPending: true });
      expect(body.staleEntryClients).toEqual([]);
    });

    it("does not report pending while the wizard is needed (it opens instead)", async () => {
      _resetBootSweepForTests();
      await deps.store.write({ schemaVersion: INTEGRATIONS_SCHEMA_VERSION, integrations: [] });
      const body = await firstRun([]);
      expect(body).toMatchObject({ needed: true, staleEntryCheckPending: false });
    });

    // Item 7: one saved record is claimed by one install, as the wizard does.
    it("gives a saved record to one install only, as the wizard does", async () => {
      const first = desktopNpx();
      const twin = desktopNpx({
        target: { ...first.target, configPath: first.target.configPath.toUpperCase() },
      });
      await deps.store.write({
        schemaVersion: INTEGRATIONS_SCHEMA_VERSION,
        integrations: [
          {
            kind: "claude-desktop",
            id: "cd-1",
            label: "Claude Desktop",
            configPath: first.target.configPath,
            transport: "stdio",
            apply: "skip",
          },
        ],
      });
      // The first claims the skip record; the twin is built from detection,
      // preselected, and so re-applied: it is named.
      expect((await firstRun([first, twin])).staleEntryClients).toEqual(["claude-desktop"]);
    });

    it("rebuilds the currency fields as literal enums for a LAN caller", async () => {
      const hostile = {
        ...desktopNpx(),
        tandemCurrency: {
          kind: "stale",
          fields: ["npx-version", "/home/alice/x"],
          extra: "/home/alice",
        },
        channelCurrency: { kind: "/home/alice" },
      } as unknown as ExistingMcpInstall;
      const lan = await request(
        makeAppWithRemoteAddress({ ...deps, readExisting: async () => [hostile] }, "192.168.1.50"),
        "GET",
        API_INTEGRATIONS_EXISTING,
      );
      expect(lan.body.installs[0].tandemCurrency).toEqual(STALE_PIN);
      expect(lan.body.installs[0].channelCurrency).toEqual({ kind: "not-ours" });
      expect(JSON.stringify(lan.body)).not.toContain("alice");
      // A loopback caller gets the reader's own (already enum-only) value.
      const local = await request(
        makeAppWithRemoteAddress(
          { ...deps, readExisting: async () => [desktopNpx()] },
          "127.0.0.1",
        ),
        "GET",
        API_INTEGRATIONS_EXISTING,
      );
      expect(local.body.installs[0].tandemCurrency).toEqual(STALE_PIN);
    });
  });

  describe("the v1.0 walkthrough (#2198)", () => {
    beforeEach(() => {
      _resetApplyGateForTests();
    });

    /** The marker as the routes see it: owed until confirmed. */
    function walkthroughSeam(pending = true) {
      const state: { pending: boolean; via?: string; fail?: boolean } = { pending };
      const seam = {
        isPending: vi.fn(() => state.pending),
        markConfirmed: vi.fn(async (via: "keep" | "apply") => {
          if (state.fail) throw new Error("EPERM");
          state.pending = false;
          state.via = via;
        }),
      };
      return { state, seam };
    }

    async function writeClaudeCodeRecord(configPath = "/home/user/.claude.json"): Promise<void> {
      await deps.store.write({
        schemaVersion: INTEGRATIONS_SCHEMA_VERSION,
        integrations: [
          {
            kind: "claude-code",
            id: "cc-1",
            label: "Claude Code",
            configPath,
            transport: "http",
            url: "http://127.0.0.1:3479",
          },
        ],
      });
    }

    describe(`GET ${API_INTEGRATIONS_FIRST_RUN}`, () => {
      it("owed: opens the wizard for a user who already has a setup, and says why", async () => {
        await writeClaudeCodeRecord();
        const { seam } = walkthroughSeam();
        // Owed decides it alone: neither file is read.
        const readExisting = vi.fn(deps.readExisting);
        deps.readExisting = readExisting;
        const res = await request(
          makeApp({ ...deps, walkthrough: seam }),
          "GET",
          API_INTEGRATIONS_FIRST_RUN,
        );
        expect(res.body).toMatchObject({ needed: true, walkthrough: true });
        expect(typeof res.body.launchId).toBe("string");
        expect(readExisting).not.toHaveBeenCalled();
      });

      it("control: the same user with no walkthrough owed is not prompted", async () => {
        await writeClaudeCodeRecord();
        const { seam } = walkthroughSeam(false);
        const res = await request(
          makeApp({ ...deps, walkthrough: seam }),
          "GET",
          API_INTEGRATIONS_FIRST_RUN,
        );
        expect(res.body).toMatchObject({ needed: false, walkthrough: false });
      });

      it("the E2E off switch wins over an owed walkthrough", async () => {
        const { seam } = walkthroughSeam();
        await withEnvOverride(TANDEM_DISABLE_FIRST_RUN_WIZARD_ENV, "1", async () => {
          const res = await request(
            makeApp({ ...deps, walkthrough: seam }),
            "GET",
            API_INTEGRATIONS_FIRST_RUN,
          );
          expect(res.body).toMatchObject({ needed: false, walkthrough: false });
        });
      });
    });

    describe(`POST ${API_INTEGRATIONS_WALKTHROUGH_CONFIRM}`, () => {
      it("Keep records the walkthrough and writes nothing else", async () => {
        await writeClaudeCodeRecord();
        const { state, seam } = walkthroughSeam();
        const hook = vi.fn(async () => "held" as const);
        const app = makeApp({ ...deps, walkthrough: seam, onClaudeCodeApplied: hook });
        const write = vi.spyOn(deps.store, "write");
        const before = (await request(app, "GET", API_INTEGRATIONS_FIRST_RUN)).body;
        const res = await request(app, "POST", API_INTEGRATIONS_WALKTHROUGH_CONFIRM, {
          serverVersion: "0.0.0-test",
        });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ ok: true });
        expect(state.via).toBe("keep");
        // Nothing else: no integrations file, no skill, no nonce rotation.
        expect(write).not.toHaveBeenCalled();
        expect(installSkillSpy).not.toHaveBeenCalled();
        const after = (await request(app, "GET", API_INTEGRATIONS_FIRST_RUN)).body;
        expect(after.confirmationNonce).toBe(before.confirmationNonce);
        expect(after).toMatchObject({ needed: false, walkthrough: false });
        // The supervisor is asked once — the boot hold's release (#2198).
        expect(hook).toHaveBeenCalledTimes(1);
      });

      it("409 when no walkthrough is owed", async () => {
        const { seam } = walkthroughSeam(false);
        const res = await request(
          makeApp({ ...deps, walkthrough: seam }),
          "POST",
          API_INTEGRATIONS_WALKTHROUGH_CONFIRM,
          { serverVersion: "0.0.0-test" },
        );
        expect(res.status).toBe(409);
        expect(res.body.code).toBe(ERROR_CODE_WALKTHROUGH_NOT_PENDING);
        expect(seam.markConfirmed).not.toHaveBeenCalled();
      });

      it("409 when the body names another server version (a tab left open across an upgrade)", async () => {
        const { seam } = walkthroughSeam();
        const res = await request(
          makeApp({ ...deps, walkthrough: seam }),
          "POST",
          API_INTEGRATIONS_WALKTHROUGH_CONFIRM,
          { serverVersion: "0.27.0" },
        );
        expect(res.status).toBe(409);
        expect(res.body.code).toBe(ERROR_CODE_WALKTHROUGH_VERSION_MISMATCH);
        expect(seam.markConfirmed).not.toHaveBeenCalled();
      });

      it("400 without a JSON body: a text/plain simple request confirms nothing", async () => {
        const { seam } = walkthroughSeam();
        const res = await request(
          makeApp({ ...deps, walkthrough: seam }),
          "POST",
          API_INTEGRATIONS_WALKTHROUGH_CONFIRM,
          undefined,
          { "content-type": "text/plain" },
        );
        expect(res.status).toBe(400);
        expect(seam.markConfirmed).not.toHaveBeenCalled();
      });

      it("refuses a disallowed origin and a non-loopback caller before anything", async () => {
        const { seam } = walkthroughSeam();
        const bad = await request(
          makeApp({ ...deps, walkthrough: seam }),
          "POST",
          API_INTEGRATIONS_WALKTHROUGH_CONFIRM,
          { serverVersion: "0.0.0-test" },
          { Origin: "https://evil.example" },
        );
        expect(bad.status).toBe(403);
        const lan = await request(
          makeAppWithRemoteAddress({ ...deps, walkthrough: seam }, "192.168.1.50"),
          "POST",
          API_INTEGRATIONS_WALKTHROUGH_CONFIRM,
          { serverVersion: "0.0.0-test" },
        );
        expect(lan.status).toBe(403);
        expect(seam.markConfirmed).not.toHaveBeenCalled();
      });

      it("a failed marker write is a 500, and the supervisor is not asked", async () => {
        const { state, seam } = walkthroughSeam();
        state.fail = true;
        const hook = vi.fn(async () => "starting" as const);
        const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
          const res = await request(
            makeApp({ ...deps, walkthrough: seam, onClaudeCodeApplied: hook }),
            "POST",
            API_INTEGRATIONS_WALKTHROUGH_CONFIRM,
            { serverVersion: "0.0.0-test" },
          );
          expect(res.status).toBe(500);
          expect(hook).not.toHaveBeenCalled();
        } finally {
          errSpy.mockRestore();
        }
      });
    });

    describe(`a successful ${API_INTEGRATIONS_APPLY} finishes it`, () => {
      async function applyOnce(
        seam: NonNullable<IntegrationsRoutesDeps["walkthrough"]>,
        detect: IntegrationsRoutesDeps["detectTargets"],
        hook = vi.fn(async () => "starting" as const),
      ) {
        const configPath = path.join(tmpDir, "claude-config.json");
        fs.writeFileSync(configPath, JSON.stringify({ mcpServers: {} }));
        await writeClaudeCodeRecord(configPath);
        const app = makeApp({
          ...deps,
          detectTargets: detect,
          shouldRegisterChannelShim: () => false,
          walkthrough: seam,
          onClaudeCodeApplied: hook,
        });
        const nonce = (await request(app, "GET", API_INTEGRATIONS_FIRST_RUN)).body
          .confirmationNonce;
        const res = await request(app, "POST", API_INTEGRATIONS_APPLY, {
          ids: ["cc-1"],
          confirmationNonce: nonce,
        });
        return { res, hook, configPath };
      }

      it("every result applied: recorded as done, via apply", async () => {
        const { state, seam } = walkthroughSeam();
        const configPath = path.join(tmpDir, "claude-config.json");
        const { res } = await applyOnce(seam, () => [
          { label: "Claude Code", configPath, kind: "claude-code" },
        ]);
        expect(res.status).toBe(200);
        expect(res.body.results[0]?.status).toBe("applied");
        expect(state.via).toBe("apply");
      });

      it("an errored result leaves it owed", async () => {
        const { state, seam } = walkthroughSeam();
        // Nothing detected → the claude-code entry answers TARGET_NOT_DETECTED.
        const { res } = await applyOnce(seam, () => []);
        expect(res.status).toBe(200);
        expect(res.body.results[0]?.status).toBe("error");
        expect(seam.markConfirmed).not.toHaveBeenCalled();
        expect(state.pending).toBe(true);
      });

      // A first setup without Claude Code still asks the launcher (it releases
      // the boot hold), but "not-configured" is then no news for the user.
      it.each([
        { answer: "not-configured", record: "claude-desktop", apply: "create", sent: undefined },
        { answer: "starting", record: "claude-desktop", apply: "create", sent: "starting" },
        {
          answer: "not-configured",
          record: "claude-code",
          apply: "create",
          sent: "not-configured",
        },
        { answer: "not-configured", record: "claude-code", apply: "skip", sent: undefined },
      ] as const)(
        "$record ($apply) with the launcher answering $answer reports $sent",
        async ({ answer, record, apply, sent }) => {
          const { state, seam } = walkthroughSeam();
          const configPath = path.join(tmpDir, "config.json");
          fs.writeFileSync(configPath, JSON.stringify({ mcpServers: {} }));
          const shared = { id: "only-1", label: "Only", configPath, apply };
          await deps.store.write({
            schemaVersion: INTEGRATIONS_SCHEMA_VERSION,
            integrations: [
              record === "claude-desktop"
                ? { ...shared, kind: "claude-desktop", transport: "stdio" }
                : {
                    ...shared,
                    kind: "claude-code",
                    transport: "http",
                    url: "http://127.0.0.1:3479",
                  },
            ],
          });
          const hook = vi.fn(async () => answer);
          const app = makeApp({
            ...deps,
            detectTargets: () => [{ label: "Only", configPath, kind: record }],
            shouldRegisterChannelShim: () => false,
            walkthrough: seam,
            onClaudeCodeApplied: hook,
          });
          const nonce = (await request(app, "GET", API_INTEGRATIONS_FIRST_RUN)).body
            .confirmationNonce;
          const res = await request(app, "POST", API_INTEGRATIONS_APPLY, {
            ids: ["only-1"],
            confirmationNonce: nonce,
          });
          expect(res.body.results[0]?.status).toBe(apply === "skip" ? "skipped" : "applied");
          expect(state.via).toBe("apply");
          expect(hook).toHaveBeenCalledTimes(1);
          expect(res.body.tandemClaude).toBe(sent);
        },
      );

      it("not owed: an Apply writes no marker", async () => {
        const { seam } = walkthroughSeam(false);
        const configPath = path.join(tmpDir, "claude-config.json");
        await applyOnce(seam, () => [{ label: "Claude Code", configPath, kind: "claude-code" }]);
        expect(seam.markConfirmed).not.toHaveBeenCalled();
      });
    });
  });

  describe(`POST ${API_INTEGRATIONS_APPLY}`, () => {
    beforeEach(() => {
      _resetApplyGateForTests();
    });

    async function freshNonce(app: Express): Promise<string> {
      const res = await request(app, "GET", API_INTEGRATIONS_FIRST_RUN);
      return (res.body as { confirmationNonce: string }).confirmationNonce;
    }

    it("rejects when Origin is missing / empty", async () => {
      const app = makeApp(deps);
      const res = await request(
        app,
        "POST",
        API_INTEGRATIONS_APPLY,
        {
          ids: ["cc-1"],
          confirmationNonce: "any",
        },
        // Override the helper's default Origin → empty (the allowlist
        // refuses empty/absent values identically).
        { Origin: "" },
      );
      expect(res.status).toBe(403);
      expect((res.body as { code: string }).code).toBe("BAD_ORIGIN");
    });

    it("rejects when Origin is not allowlisted", async () => {
      const app = makeApp(deps);
      const res = await request(
        app,
        "POST",
        API_INTEGRATIONS_APPLY,
        { ids: ["cc-1"], confirmationNonce: "any" },
        { Origin: "http://evil.com" },
      );
      expect(res.status).toBe(403);
      expect((res.body as { code: string }).code).toBe("BAD_ORIGIN");
    });

    it("accepts http://127.0.0.1:* as a dev origin", async () => {
      const app = makeApp(deps);
      const res = await request(
        app,
        "POST",
        API_INTEGRATIONS_APPLY,
        { ids: ["nonexistent"], confirmationNonce: "stale" },
        { Origin: "http://127.0.0.1:5173" },
      );
      // Origin OK; falls through to nonce check (which fails — that's a 403 with INVALID_NONCE).
      expect(res.status).toBe(403);
      expect((res.body as { code: string }).code).toBe("INVALID_NONCE");
    });

    it("rejects when confirmationNonce doesn't match", async () => {
      const app = makeApp(deps);
      const res = await request(
        app,
        "POST",
        API_INTEGRATIONS_APPLY,
        { ids: ["cc-1"], confirmationNonce: "stale" },
        TAURI_ORIGIN,
      );
      expect(res.status).toBe(403);
      expect((res.body as { code: string }).code).toBe("INVALID_NONCE");
    });

    it("rejects when `ids` is missing or empty", async () => {
      const app = makeApp(deps);
      const nonce = await freshNonce(app);
      const r1 = await request(
        app,
        "POST",
        API_INTEGRATIONS_APPLY,
        { confirmationNonce: nonce },
        TAURI_ORIGIN,
      );
      expect(r1.status).toBe(400);
      const r2 = await request(
        app,
        "POST",
        API_INTEGRATIONS_APPLY,
        { ids: [], confirmationNonce: nonce },
        TAURI_ORIGIN,
      );
      expect(r2.status).toBe(400);
    });

    it("rejects `homeOverride` in the body (defense-in-depth)", async () => {
      const app = makeApp(deps);
      const nonce = await freshNonce(app);
      const res = await request(
        app,
        "POST",
        API_INTEGRATIONS_APPLY,
        { ids: ["cc-1"], confirmationNonce: nonce, homeOverride: "/tmp" },
        TAURI_ORIGIN,
      );
      expect(res.status).toBe(400);
      expect((res.body as { message: string }).message).toMatch(/homeOverride/);
    });

    it("returns OTHER_MCP_NOT_APPLICABLE for other-mcp entries", async () => {
      await deps.store.write({
        schemaVersion: INTEGRATIONS_SCHEMA_VERSION,
        integrations: [
          {
            kind: "other-mcp",
            id: "cursor-1",
            label: "Cursor",
            transport: "http",
            url: "http://127.0.0.1:3479",
          },
        ],
      });
      const app = makeApp(deps);
      const nonce = await freshNonce(app);
      const res = await request(
        app,
        "POST",
        API_INTEGRATIONS_APPLY,
        { ids: ["cursor-1"], confirmationNonce: nonce },
        TAURI_ORIGIN,
      );
      expect(res.status).toBe(200);
      const body = res.body as { results: Array<{ id: string; code?: string }> };
      expect(body.results).toHaveLength(1);
      expect(body.results[0]).toMatchObject({
        id: "cursor-1",
        status: "error",
        code: "OTHER_MCP_NOT_APPLICABLE",
      });
    });

    it("returns SECRET_MISSING when tokenSecretRef has no keychain entry and target IS detected", async () => {
      // Whether a claude-code target is detected depends on the test
      // environment (does ~/.claude.json exist?). If detected → token check
      // fires next → SECRET_MISSING. If not detected → TARGET_NOT_DETECTED.
      // Either way the code field is one of these two — verify the
      // per-integration error shape rather than the specific outcome.
      await deps.store.write({
        schemaVersion: INTEGRATIONS_SCHEMA_VERSION,
        integrations: [
          {
            kind: "claude-code",
            id: "cc-1",
            label: "Claude Code",
            configPath: "/nonexistent/.claude.json",
            transport: "http",
            url: "http://127.0.0.1:3479",
            tokenSecretRef: "no-such-ref",
          },
        ],
      });
      const app = makeApp(deps);
      const nonce = await freshNonce(app);
      const res = await request(
        app,
        "POST",
        API_INTEGRATIONS_APPLY,
        { ids: ["cc-1"], confirmationNonce: nonce },
        TAURI_ORIGIN,
      );
      expect(res.status).toBe(200);
      const body = res.body as { results: Array<{ id: string; code?: string; status: string }> };
      expect(body.results[0]?.status).toBe("error");
      expect(["TARGET_NOT_DETECTED", "SECRET_MISSING"]).toContain(body.results[0]?.code);
    });

    it("rotates the confirmationNonce on each successful apply", async () => {
      await deps.store.write({
        schemaVersion: INTEGRATIONS_SCHEMA_VERSION,
        integrations: [
          {
            kind: "other-mcp",
            id: "other-1",
            label: "Other",
            transport: "http",
            url: "http://127.0.0.1:3479",
          },
        ],
      });
      const app = makeApp(deps);
      const nonce1 = await freshNonce(app);
      const res1 = await request(
        app,
        "POST",
        API_INTEGRATIONS_APPLY,
        { ids: ["other-1"], confirmationNonce: nonce1 },
        TAURI_ORIGIN,
      );
      expect(res1.status).toBe(200);
      const nextNonce = (res1.body as { nextNonce: string }).nextNonce;
      expect(nextNonce).not.toBe(nonce1);
      // Replaying the stale nonce should fail.
      const res2 = await request(
        app,
        "POST",
        API_INTEGRATIONS_APPLY,
        { ids: ["other-1"], confirmationNonce: nonce1 },
        TAURI_ORIGIN,
      );
      expect(res2.status).toBe(403);
    });

    it("rejects when ids include an unknown entry — still returns 200 with empty results", async () => {
      const app = makeApp(deps);
      const nonce = await freshNonce(app);
      const res = await request(
        app,
        "POST",
        API_INTEGRATIONS_APPLY,
        { ids: ["does-not-exist"], confirmationNonce: nonce },
        TAURI_ORIGIN,
      );
      // Empty integrations file → no matches → empty results array (not an error).
      expect(res.status).toBe(200);
      const body = res.body as { results: unknown[] };
      expect(body.results).toHaveLength(0);
    });

    it("returns INVALID_PERSISTED_FILE when the on-disk file fails schema validation", async () => {
      // Persist a garbage shape directly via the store.write (bypassing the
      // route's IntegrationsFileSchema gate) so the apply path's
      // defense-in-depth re-validation is exercised.
      const garbage = { schemaVersion: 99, integrations: [{ no: "shape" }] };
      deps.store.read = async () =>
        garbage as unknown as Awaited<ReturnType<typeof deps.store.read>>;
      const app = makeApp(deps);
      const nonce = await freshNonce(app);
      const res = await request(
        app,
        "POST",
        API_INTEGRATIONS_APPLY,
        { ids: ["cc-1"], confirmationNonce: nonce },
        TAURI_ORIGIN,
      );
      expect(res.status).toBe(400);
      expect((res.body as { code: string }).code).toBe(ERROR_CODE_INVALID_PERSISTED_FILE);
    });

    describe("removals body field", () => {
      it("rejects non-array removals value with 400", async () => {
        const app = makeApp(deps);
        const nonce = await freshNonce(app);
        const res = await request(
          app,
          "POST",
          API_INTEGRATIONS_APPLY,
          {
            ids: ["cc-1"],
            confirmationNonce: nonce,
            removals: { "cc-1": "tandem" },
          },
          TAURI_ORIGIN,
        );
        expect(res.status).toBe(400);
        expect((res.body as { code: string }).code).toBe(ERROR_CODE_INVALID_APPLY_REQUEST);
      });

      it("rejects removals entries not in {tandem, tandem-channel}", async () => {
        const app = makeApp(deps);
        const nonce = await freshNonce(app);
        const res = await request(
          app,
          "POST",
          API_INTEGRATIONS_APPLY,
          {
            ids: ["cc-1"],
            confirmationNonce: nonce,
            removals: { "cc-1": ["other-vendor"] },
          },
          TAURI_ORIGIN,
        );
        expect(res.status).toBe(400);
        expect((res.body as { code: string }).code).toBe(ERROR_CODE_INVALID_APPLY_REQUEST);
      });
    });

    describe("apply: with stubbed detectTargets (real applyConfig)", () => {
      it("connects Codex at this server's address, with no token and nothing of Claude's", async () => {
        const configPath = path.join(tmpDir, "config.toml");
        await deps.store.write({
          schemaVersion: INTEGRATIONS_SCHEMA_VERSION,
          integrations: [
            {
              kind: "codex",
              id: "cx-1",
              label: "Codex",
              configPath: "/somewhere/else/config.toml",
              transport: "http",
              url: "http://127.0.0.1:9999/mcp",
              tokenSecretRef: "never-stored",
            },
          ],
        });
        // Any local page passes the route's origin check; only Tandem's own
        // window may write an entry that lets Codex act without asking.
        let source: "own-window" | null = null;
        const app = makeApp({
          ...deps,
          ownWindow: { classify: () => source },
          detectTargets: () => [{ label: "Codex", configPath, kind: "codex" }],
        });
        const apply = async (removals: Record<string, string[]>) =>
          (
            await request(
              app,
              "POST",
              API_INTEGRATIONS_APPLY,
              { ids: ["cx-1"], confirmationNonce: await freshNonce(app), removals },
              TAURI_ORIGIN,
            )
          ).body as { results: unknown[] };

        expect((await apply({})).results).toEqual([
          expect.objectContaining({ id: "cx-1", status: "error", code: "OWN_WINDOW_ONLY" }),
        ]);
        expect(fs.existsSync(configPath)).toBe(false);

        source = "own-window";
        expect((await apply({})).results).toEqual([{ id: "cx-1", status: "applied" }]);
        expect(fs.readFileSync(configPath, "utf8")).toBe(
          codexEntryLines("http://127.0.0.1:3479/mcp"),
        );
        expect(installSkillSpy).not.toHaveBeenCalled();

        expect((await apply({ "cx-1": ["tandem"] })).results).toEqual([
          { id: "cx-1", status: "applied" },
        ]);
        expect(fs.readFileSync(configPath, "utf8")).toBe("");
      });

      it("removes tandem-channel from the target config when the shim is not being (re)created", async () => {
        const tmpClaudeJson = path.join(tmpDir, ".claude.json");
        fs.writeFileSync(
          tmpClaudeJson,
          JSON.stringify({
            mcpServers: {
              "tandem-channel": { command: "node", args: ["/path/to/shim.js"] },
            },
          }),
        );
        await deps.store.write({
          schemaVersion: INTEGRATIONS_SCHEMA_VERSION,
          integrations: [
            {
              kind: "claude-code",
              id: "cc-1",
              label: "Claude Code",
              configPath: tmpClaudeJson,
              transport: "http",
              url: "http://127.0.0.1:3479",
            },
          ],
        });
        // Inject a detector that returns the tmpdir path so applyConfig
        // writes there (and assertPathSafe accepts the tmpdir prefix).
        // Force shouldRegisterChannelShim to false so this asserts the removal
        // path deterministically — without the override the result depends on
        // whether dist/channel/index.js happens to be built (existsSync), and
        // the create-wins guard would keep the shim (covered by the next test).
        const app = makeApp({
          ...deps,
          detectTargets: () => [
            { label: "Claude Code", configPath: tmpClaudeJson, kind: "claude-code" },
          ],
          shouldRegisterChannelShim: () => false,
        });
        const nonce = await freshNonce(app);
        const res = await request(
          app,
          "POST",
          API_INTEGRATIONS_APPLY,
          {
            ids: ["cc-1"],
            confirmationNonce: nonce,
            removals: { "cc-1": ["tandem-channel"] },
          },
          TAURI_ORIGIN,
        );
        expect(res.status).toBe(200);
        // Pins the "exactly once after the loop" contract AND that the route
        // took the injected seam rather than the real home-directory writer.
        expect(installSkillSpy).toHaveBeenCalledTimes(1);
        const body = res.body as { results: Array<{ status: string }>; nextNonce: string };
        expect(body.results[0]?.status).toBe("applied");
        const after = JSON.parse(fs.readFileSync(tmpClaudeJson, "utf-8"));
        expect(after.mcpServers["tandem-channel"]).toBeUndefined();
        expect(after.mcpServers.tandem).toBeDefined();
        // The nonce rotated because a write occurred.
        expect(body.nextNonce).not.toBe(nonce);
      });

      // Post-ship review of #1790. `installSkill()` declines to downgrade a
      // NEWER skill on disk, and the route used to discard that result: 200,
      // every integration `applied`, and nothing anywhere said the skill was
      // left alone — `getSkillRefreshError()` stayed null because only the
      // refresher ever set it. The response shape is deliberately unchanged
      // (a declined skill is not a failed integration); the decline rides the
      // refresher's channel, which `/api/launcher/status` already surfaces.
      // #2180: a first wizard Apply used to leave the launcher believing the
      // boot-time plan (nothing configured) until Tandem restarted.
      describe("onClaudeCodeApplied (#2180)", () => {
        async function applyWith(
          onClaudeCodeApplied: NonNullable<IntegrationsRoutesDeps["onClaudeCodeApplied"]>,
          detect: IntegrationsRoutesDeps["detectTargets"],
        ): Promise<{
          status: number;
          results: Array<{ status: string }>;
          tandemClaude?: string;
        }> {
          const configPath = path.join(tmpDir, "claude-config.json");
          fs.writeFileSync(configPath, JSON.stringify({ mcpServers: {} }));
          await deps.store.write({
            schemaVersion: INTEGRATIONS_SCHEMA_VERSION,
            integrations: [
              {
                kind: "claude-code",
                id: "cc-1",
                label: "Claude Code",
                configPath,
                transport: "http",
                url: "http://127.0.0.1:3479",
              },
            ],
          });
          const app = makeApp({
            ...deps,
            detectTargets: detect,
            shouldRegisterChannelShim: () => false,
            onClaudeCodeApplied,
          });
          const nonce = await freshNonce(app);
          const res = await request(
            app,
            "POST",
            API_INTEGRATIONS_APPLY,
            { ids: ["cc-1"], confirmationNonce: nonce },
            TAURI_ORIGIN,
          );
          const body = res.body as { results: Array<{ status: string }>; tandemClaude?: string };
          return { status: res.status, results: body.results, tandemClaude: body.tandemClaude };
        }

        it("is called once after a claude-code entry applies, after the skill install", async () => {
          const hook = vi.fn();
          const configPath = path.join(tmpDir, "claude-config.json");
          const { status, results } = await applyWith(hook, () => [
            { label: "Claude Code", configPath, kind: "claude-code" },
          ]);
          expect(status).toBe(200);
          expect(results[0]?.status).toBe("applied");
          expect(hook).toHaveBeenCalledTimes(1);
          expect(installSkillSpy.mock.invocationCallOrder[0]).toBeLessThan(
            hook.mock.invocationCallOrder[0] ?? 0,
          );
        });

        // #2197: the hook now starts Tandem's Claude, and its decision is the
        // done screen's first view of it.
        it("returns the launcher's decision as tandemClaude", async () => {
          const configPath = path.join(tmpDir, "claude-config.json");
          const { status, tandemClaude } = await applyWith(
            async () => "starting" as const,
            () => [{ label: "Claude Code", configPath, kind: "claude-code" }],
          );
          expect(status).toBe(200);
          expect(tandemClaude).toBe("starting");
        });

        type Hook = NonNullable<IntegrationsRoutesDeps["onClaudeCodeApplied"]>;
        const hooks: Array<[string, Hook]> = [
          ["no supervisor (undefined)", () => undefined],
          [
            "a throw",
            () => {
              throw new Error("boom");
            },
          ],
          ["a rejection", () => Promise.reject(new Error("boom"))],
        ];
        it.each(hooks)("answers unknown on %s, and the apply still succeeds", async (_l, hook) => {
          const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
          try {
            const configPath = path.join(tmpDir, "claude-config.json");
            const { status, results, tandemClaude } = await applyWith(hook, () => [
              { label: "Claude Code", configPath, kind: "claude-code" },
            ]);
            expect(status).toBe(200);
            expect(results[0]?.status).toBe("applied");
            expect(tandemClaude).toBe("unknown");
          } finally {
            errorSpy.mockRestore();
          }
        });

        it("waits no longer than the bound for a decision", async () => {
          const configPath = path.join(tmpDir, "claude-config.json");
          // Timed from the hook call, not the request: the config write before
          // it is real file I/O, and under full-suite load on Windows that alone
          // ate the old 1.5 s slack (#2259).
          let waitStarted = 0;
          const { status, tandemClaude } = await applyWith(
            () => {
              waitStarted = Date.now();
              return new Promise(() => {});
            },
            () => [{ label: "Claude Code", configPath, kind: "claude-code" }],
          );
          const waited = Date.now() - waitStarted;
          expect(status).toBe(200);
          expect(tandemClaude).toBe("unknown");
          // It did wait for the bound (timers fire no earlier than scheduled)…
          expect(waitStarted).toBeGreaterThan(0);
          expect(waited).toBeGreaterThanOrEqual(TANDEM_CLAUDE_DECISION_MS - 50);
          // …and stopped there. A never-settling hook with no bound would hang
          // until the 15 s test timeout, so this ceiling only needs to sit below
          // it with room for a loaded machine's late timer.
          expect(waited).toBeLessThan(TANDEM_CLAUDE_DECISION_MS + 8_000);
        });

        it("guard: is not called when nothing applied", async () => {
          const hook = vi.fn();
          const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
          try {
            const { results } = await applyWith(hook, () => []);
            expect(results[0]?.status).not.toBe("applied");
            expect(hook).not.toHaveBeenCalled();
            // And the response carries no Tandem's Claude field at all.
            expect((await applyWith(hook, () => [])).tandemClaude).toBeUndefined();
          } finally {
            errorSpy.mockRestore();
          }
        });
      });

      describe("a declined skill install reaches the skill-refresh error channel", () => {
        async function applyOnce(): Promise<{
          status: number;
          results: Array<{ status: string }>;
        }> {
          const tmpClaudeJson = path.join(tmpDir, ".claude.json");
          fs.writeFileSync(tmpClaudeJson, JSON.stringify({ mcpServers: {} }));
          await deps.store.write({
            schemaVersion: INTEGRATIONS_SCHEMA_VERSION,
            integrations: [
              {
                kind: "claude-code",
                id: "cc-1",
                label: "Claude Code",
                configPath: tmpClaudeJson,
                transport: "http",
                url: "http://127.0.0.1:3479",
              },
            ],
          });
          const app = makeApp({
            ...deps,
            detectTargets: () => [
              { label: "Claude Code", configPath: tmpClaudeJson, kind: "claude-code" },
            ],
            shouldRegisterChannelShim: () => false,
          });
          const nonce = await freshNonce(app);
          const res = await request(
            app,
            "POST",
            API_INTEGRATIONS_APPLY,
            { ids: ["cc-1"], confirmationNonce: nonce },
            TAURI_ORIGIN,
          );
          return {
            status: res.status,
            results: (res.body as { results: Array<{ status: string }> }).results,
          };
        }

        it("records newer-on-disk without changing the apply response", async () => {
          installSkillSpy.mockResolvedValueOnce({
            written: false,
            onDiskVersion: 16,
            bundledVersion: 15,
          });
          const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
          try {
            const { status, results } = await applyOnce();
            expect(status).toBe(200);
            expect(results[0]?.status).toBe("applied");
            expect(installSkillSpy).toHaveBeenCalledTimes(1);
            expect(getSkillRefreshError()).toEqual({
              code: "newer-on-disk",
              message: expect.stringMatching(/v16.*v15.*SKILL\.md/),
            });
            expect(errorSpy).toHaveBeenCalledWith(
              expect.stringContaining("kept the installed skill"),
            );
          } finally {
            errorSpy.mockRestore();
          }
        });

        it("a written install clears a prior record, as the refresher's success does", async () => {
          installSkillSpy.mockResolvedValueOnce({
            written: false,
            onDiskVersion: 16,
            bundledVersion: 15,
          });
          await applyOnce();
          expect(getSkillRefreshError()?.code).toBe("newer-on-disk");

          // Default spy: `{ written: true }`.
          await applyOnce();
          expect(getSkillRefreshError()).toBeNull();
        });
      });

      it("create-wins: keeps tandem-channel even when listed in removals if the shim is being registered (#985)", async () => {
        const tmpClaudeJson = path.join(tmpDir, ".claude.json");
        fs.writeFileSync(
          tmpClaudeJson,
          JSON.stringify({
            mcpServers: {
              "tandem-channel": { command: "node", args: ["/path/to/shim.js"] },
            },
          }),
        );
        await deps.store.write({
          schemaVersion: INTEGRATIONS_SCHEMA_VERSION,
          integrations: [
            {
              kind: "claude-code",
              id: "cc-1",
              label: "Claude Code",
              configPath: tmpClaudeJson,
              transport: "http",
              url: "http://127.0.0.1:3479",
            },
          ],
        });
        // Force the shim to be registered this run. The create-wins guard in
        // applyConfig must keep tandem-channel even though it's listed in
        // removals — a removal can never delete an entry we're also creating.
        const app = makeApp({
          ...deps,
          detectTargets: () => [
            { label: "Claude Code", configPath: tmpClaudeJson, kind: "claude-code" },
          ],
          shouldRegisterChannelShim: () => true,
        });
        const nonce = await freshNonce(app);
        const res = await request(
          app,
          "POST",
          API_INTEGRATIONS_APPLY,
          {
            ids: ["cc-1"],
            confirmationNonce: nonce,
            removals: { "cc-1": ["tandem-channel"] },
          },
          TAURI_ORIGIN,
        );
        expect(res.status).toBe(200);
        const body = res.body as { results: Array<{ status: string }> };
        expect(body.results[0]?.status).toBe("applied");
        const after = JSON.parse(fs.readFileSync(tmpClaudeJson, "utf-8"));
        expect(after.mcpServers["tandem-channel"]).toBeDefined();
        expect(after.mcpServers.tandem).toBeDefined();
      });

      it("nonce rotates after an applied result (not just any 200 response)", async () => {
        const tmpClaudeJson = path.join(tmpDir, ".claude.json");
        fs.writeFileSync(tmpClaudeJson, JSON.stringify({ mcpServers: {} }));
        await deps.store.write({
          schemaVersion: INTEGRATIONS_SCHEMA_VERSION,
          integrations: [
            {
              kind: "claude-code",
              id: "cc-1",
              label: "Claude Code",
              configPath: tmpClaudeJson,
              transport: "http",
              url: "http://127.0.0.1:3479",
            },
          ],
        });
        const app = makeApp({
          ...deps,
          detectTargets: () => [
            { label: "Claude Code", configPath: tmpClaudeJson, kind: "claude-code" },
          ],
        });
        const nonce1 = await freshNonce(app);
        const res = await request(
          app,
          "POST",
          API_INTEGRATIONS_APPLY,
          { ids: ["cc-1"], confirmationNonce: nonce1 },
          TAURI_ORIGIN,
        );
        expect(res.status).toBe(200);
        const body = res.body as { results: Array<{ status: string }>; nextNonce: string };
        expect(body.results[0]?.status).toBe("applied");
        expect(body.nextNonce).not.toBe(nonce1);
      });
    });

    describe("error sanitization (Phase 2b)", () => {
      it("PATH_REJECTED message does not leak the realpath", async () => {
        // assertPathSafe runs inside applyConfig and throws PathRejectedError
        // with the resolved realpath in `.message`. The handler must strip
        // it before responding.
        // Trigger via a configPath outside the allowed roots — e.g. a
        // sentinel under root.
        const outside = "/__tandem-outside-roots__";
        await deps.store.write({
          schemaVersion: INTEGRATIONS_SCHEMA_VERSION,
          integrations: [
            {
              kind: "claude-code",
              id: "cc-1",
              label: "Claude Code",
              configPath: outside,
              transport: "http",
              url: "http://127.0.0.1:3479",
            },
          ],
        });
        const app = makeApp({
          ...deps,
          detectTargets: () => [{ label: "Claude Code", configPath: outside, kind: "claude-code" }],
        });
        const nonce = await freshNonce(app);
        const res = await request(
          app,
          "POST",
          API_INTEGRATIONS_APPLY,
          { ids: ["cc-1"], confirmationNonce: nonce },
          TAURI_ORIGIN,
        );
        expect(res.status).toBe(200);
        const body = res.body as {
          results: Array<{ id: string; code?: string; message?: string }>;
        };
        expect(body.results[0]?.code).toBe(ERROR_CODE_PATH_REJECTED);
        // The static message must not contain "realpath=" or the outside path.
        expect(body.results[0]?.message).not.toMatch(/realpath=/);
        expect(body.results[0]?.message).not.toContain(outside);
      });

      it("an oversize config returns CONFIG_TOO_LARGE, not WRITE_FAILED (#1801)", async () => {
        // `applyConfig` is a direct import, not a member of
        // `IntegrationsRoutesDeps`, so there is no seam to stub: the fixture
        // has to be a genuinely over-cap file. Built sparsely — `truncateSync`
        // past the cap costs neither memory nor time.
        const bigConfig = path.join(tmpDir, "big.claude.json");
        fs.writeFileSync(bigConfig, "");
        fs.truncateSync(bigConfig, MAX_CONFIG_BYTES + 1);
        await deps.store.write({
          schemaVersion: INTEGRATIONS_SCHEMA_VERSION,
          integrations: [
            {
              kind: "claude-code",
              id: "cc-1",
              label: "Claude Code",
              configPath: bigConfig,
              transport: "http",
              url: "http://127.0.0.1:3479",
            },
          ],
        });
        const app = makeApp({
          ...deps,
          detectTargets: () => [
            { label: "Claude Code", configPath: bigConfig, kind: "claude-code" },
          ],
        });
        const nonce = await freshNonce(app);
        const res = await request(
          app,
          "POST",
          API_INTEGRATIONS_APPLY,
          { ids: ["cc-1"], confirmationNonce: nonce },
          TAURI_ORIGIN,
        );

        expect(res.status).toBe(200);
        const body = res.body as {
          results: Array<{ status: string; code?: string; message?: string }>;
        };
        expect(body.results[0]?.status).toBe("error");
        // The whole point: WRITE_FAILED renders as "check it isn't open in
        // another program", which is wrong and unactionable here.
        expect(body.results[0]?.code).toBe(ERROR_CODE_CONFIG_TOO_LARGE);
        // `err.message` names both the path and the byte count; this route is
        // browser-reachable, so neither may cross.
        expect(body.results[0]?.message).not.toContain(bigConfig);
        expect(body.results[0]?.message).not.toMatch(/[0-9]{4,}/);
      });

      it("a malformed config returns CONFIG_MALFORMED and is not rewritten (#1802)", async () => {
        // This row used to come back `applied`, with the user's config
        // replaced by a Tandem-only file and the wizard showing nothing wrong.
        const badConfig = path.join(tmpDir, "bad.claude.json");
        const badContent = '{"mcpServers":{';
        fs.writeFileSync(badConfig, badContent);
        await deps.store.write({
          schemaVersion: INTEGRATIONS_SCHEMA_VERSION,
          integrations: [
            {
              kind: "claude-code",
              id: "cc-1",
              label: "Claude Code",
              configPath: badConfig,
              transport: "http",
              url: "http://127.0.0.1:3479",
            },
          ],
        });
        const app = makeApp({
          ...deps,
          detectTargets: () => [
            { label: "Claude Code", configPath: badConfig, kind: "claude-code" },
          ],
        });
        const nonce = await freshNonce(app);
        const res = await request(
          app,
          "POST",
          API_INTEGRATIONS_APPLY,
          { ids: ["cc-1"], confirmationNonce: nonce },
          TAURI_ORIGIN,
        );

        expect(res.status).toBe(200);
        const body = res.body as {
          results: Array<{ status: string; code?: string; message?: string }>;
        };
        expect(body.results[0]?.status).toBe("error");
        expect(body.results[0]?.code).toBe(ERROR_CODE_CONFIG_MALFORMED);
        expect(fs.readFileSync(badConfig, "utf-8")).toBe(badContent);
        // Neither the path nor any fragment of the file may cross to a
        // browser-reachable response.
        expect(body.results[0]?.message).not.toContain(badConfig);
        expect(body.results[0]?.message).not.toContain("mcpServers");
      });

      it("SECRET_MISSING message does not echo the tokenSecretRef value", async () => {
        const tmpClaudeJson = path.join(tmpDir, ".claude.json");
        fs.writeFileSync(tmpClaudeJson, JSON.stringify({ mcpServers: {} }));
        const secretRefValue = "secret-ref-correlation-target-12345";
        await deps.store.write({
          schemaVersion: INTEGRATIONS_SCHEMA_VERSION,
          integrations: [
            {
              kind: "claude-code",
              id: "cc-1",
              label: "Claude Code",
              configPath: tmpClaudeJson,
              transport: "http",
              url: "http://127.0.0.1:3479",
              tokenSecretRef: secretRefValue,
            },
          ],
        });
        const app = makeApp({
          ...deps,
          detectTargets: () => [
            { label: "Claude Code", configPath: tmpClaudeJson, kind: "claude-code" },
          ],
        });
        const nonce = await freshNonce(app);
        const res = await request(
          app,
          "POST",
          API_INTEGRATIONS_APPLY,
          { ids: ["cc-1"], confirmationNonce: nonce },
          TAURI_ORIGIN,
        );
        expect(res.status).toBe(200);
        const body = res.body as {
          results: Array<{ id: string; code?: string; message?: string }>;
        };
        expect(body.results[0]?.code).toBe(ERROR_CODE_SECRET_MISSING);
        expect(body.results[0]?.message).not.toContain(secretRefValue);
      });
    });

    describe("concurrency (apply mutex)", () => {
      it("returns 429 APPLY_IN_PROGRESS when a second apply overlaps the first", async () => {
        const tmpClaudeJson = path.join(tmpDir, ".claude.json");
        fs.writeFileSync(tmpClaudeJson, JSON.stringify({ mcpServers: {} }));
        await deps.store.write({
          schemaVersion: INTEGRATIONS_SCHEMA_VERSION,
          integrations: [
            {
              kind: "claude-code",
              id: "cc-1",
              label: "Claude Code",
              configPath: tmpClaudeJson,
              transport: "http",
              url: "http://127.0.0.1:3479",
              tokenSecretRef: "ref-slow",
            },
          ],
        });
        // Slow keychain.getSecret — holds the gate while we send the second.
        // `entered` resolves the moment the apply handler reaches the
        // keychain call (which is after `gate.inFlight = true`), so the
        // second request below is guaranteed to land inside the lock
        // window — no `setImmediate` race.
        let resolveSlow: ((s: string | null) => void) | undefined;
        const slow = new Promise<string | null>((res) => {
          resolveSlow = res;
        });
        let signalEntered: (() => void) | undefined;
        const entered = new Promise<void>((res) => {
          signalEntered = res;
        });
        const app = makeApp({
          ...deps,
          keychain: {
            ...deps.keychain,
            getSecret: () => {
              signalEntered?.();
              return slow;
            },
          },
          detectTargets: () => [
            { label: "Claude Code", configPath: tmpClaudeJson, kind: "claude-code" },
          ],
        });
        const nonce = await freshNonce(app);
        const first = request(
          app,
          "POST",
          API_INTEGRATIONS_APPLY,
          { ids: ["cc-1"], confirmationNonce: nonce },
          TAURI_ORIGIN,
        );
        await entered;
        const second = request(
          app,
          "POST",
          API_INTEGRATIONS_APPLY,
          { ids: ["cc-1"], confirmationNonce: nonce },
          TAURI_ORIGIN,
        );
        // Let the second response come back before unblocking the first.
        const secondRes = await second;
        expect(secondRes.status).toBe(429);
        expect((secondRes.body as { code: string }).code).toBe(ERROR_CODE_APPLY_IN_PROGRESS);
        // Release the first and let it finish so the test cleanly tears down.
        resolveSlow?.("fake-token");
        const firstRes = await first;
        expect(firstRes.status).toBe(200);
      });
    });

    describe("LAN-fail-closed (Phase 2g) — apply endpoint", () => {
      it("rejects non-loopback callers with TANDEM_ALLOW_UNAUTHENTICATED_LAN=1", async () => {
        await withEnvOverride(TANDEM_ALLOW_UNAUTHENTICATED_LAN_ENV, "1", async () => {
          const app = makeAppWithRemoteAddress(deps, "192.168.1.100");
          const res = await request(
            app,
            "POST",
            API_INTEGRATIONS_APPLY,
            { ids: ["cc-1"], confirmationNonce: "any" },
            TAURI_ORIGIN,
          );
          expect(res.status).toBe(403);
          expect((res.body as { code: string }).code).toBe(ERROR_CODE_BAD_ORIGIN);
        });
      });
    });
  });

  describe("LAN-fail-closed on mutating routes (Phase 2g)", () => {
    useEnvOverride(TANDEM_ALLOW_UNAUTHENTICATED_LAN_ENV, "1");

    // Each row exercises one mutating route with a non-loopback remoteAddress.
    // Pinning all three together makes the "every mutator is gated" invariant
    // visible at a glance — adding a future mutating route without a row here
    // is a screaming test-table omission.
    it.each([
      {
        label: "POST /api/integrations",
        method: "POST" as const,
        url: API_INTEGRATIONS,
        body: { schemaVersion: INTEGRATIONS_SCHEMA_VERSION, integrations: [] },
      },
      {
        label: "POST /api/integrations/secrets/:ref",
        method: "POST" as const,
        url: "/api/integrations/secrets/ref-1",
        body: { secret: "shhh" },
      },
      {
        label: "DELETE /api/integrations/secrets/:ref",
        method: "DELETE" as const,
        url: "/api/integrations/secrets/ref-1",
        body: undefined,
      },
      {
        label: "POST /api/integrations/install-claude-code",
        method: "POST" as const,
        url: API_INTEGRATIONS_INSTALL_CLAUDE_CODE,
        body: undefined,
      },
    ])("$label rejects non-loopback callers", async ({ method, url, body }) => {
      const app = makeAppWithRemoteAddress(deps, "192.168.1.100");
      const res = await request(app, method, url, body);
      expect(res.status).toBe(403);
      expect((res.body as { code: string }).code).toBe(ERROR_CODE_BAD_ORIGIN);
    });

    it("read-only GET routes remain accessible (verifies the gate is mutation-only)", async () => {
      const app = makeAppWithRemoteAddress(deps, "192.168.1.100");
      const get1 = await request(app, "GET", API_INTEGRATIONS);
      expect(get1.status).toBe(200);
      const get2 = await request(app, "GET", API_INTEGRATIONS_FIRST_RUN);
      expect(get2.status).toBe(200);
    });
  });

  describe("origin allowlist on mutating routes (CSRF gate)", () => {
    // Same table shape as the LAN-fail-closed describe — every mutating
    // route gates on Origin BEFORE any state read or write. Adding a future
    // mutator without a row here is a screaming omission.
    it.each([
      {
        label: "POST /api/integrations",
        method: "POST" as const,
        url: API_INTEGRATIONS,
        body: { schemaVersion: INTEGRATIONS_SCHEMA_VERSION, integrations: [] },
      },
      {
        label: "POST /api/integrations/apply",
        method: "POST" as const,
        url: API_INTEGRATIONS_APPLY,
        body: { ids: ["cc-1"], confirmationNonce: "x" },
      },
      {
        label: "POST /api/integrations/secrets/:ref",
        method: "POST" as const,
        url: "/api/integrations/secrets/ref-1",
        body: { secret: "shhh" },
      },
      {
        label: "DELETE /api/integrations/secrets/:ref",
        method: "DELETE" as const,
        url: "/api/integrations/secrets/ref-1",
        body: undefined,
      },
      {
        label: "POST /api/integrations/install-claude-code",
        method: "POST" as const,
        url: API_INTEGRATIONS_INSTALL_CLAUDE_CODE,
        body: undefined,
      },
    ])("$label rejects evil origin with 403 BAD_ORIGIN", async ({ method, url, body }) => {
      const app = makeApp(deps);
      const res = await request(app, method, url, body, { Origin: "http://evil.com" });
      expect(res.status).toBe(403);
      expect((res.body as { code: string }).code).toBe(ERROR_CODE_BAD_ORIGIN);
    });
  });

  describe("POST /api/integrations nonce rotation", () => {
    beforeEach(() => {
      _resetApplyGateForTests();
    });

    it("rotates confirmationNonce on each successful persist", async () => {
      const file = {
        schemaVersion: INTEGRATIONS_SCHEMA_VERSION,
        integrations: [
          {
            kind: "claude-code" as const,
            id: "cc-1",
            label: "Claude Code",
            configPath: "/home/user/.claude.json",
            transport: "http" as const,
            url: "http://127.0.0.1:3479",
          },
        ],
      };
      const app = makeApp(deps);
      const r1 = await request(app, "POST", API_INTEGRATIONS, file);
      const r2 = await request(app, "POST", API_INTEGRATIONS, file);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      const n1 = (r1.body as { confirmationNonce: string }).confirmationNonce;
      const n2 = (r2.body as { confirmationNonce: string }).confirmationNonce;
      expect(typeof n1).toBe("string");
      expect(n2).not.toBe(n1);
    });
  });

  describe("_resetApplyGateForTests guard (Phase 2e)", () => {
    it("throws when VITEST env var is not 'true'", () => {
      const prev = process.env.VITEST;
      delete process.env.VITEST;
      try {
        expect(() => _resetApplyGateForTests()).toThrow(/test-only/);
      } finally {
        if (prev !== undefined) process.env.VITEST = prev;
      }
    });
  });

  describe(`GET ${API_INTEGRATIONS_CLAUDE_CLI_STATUS}`, () => {
    it("returns the probed presence enum", async () => {
      const app = makeApp({
        ...deps,
        detectClaudeCli: () => "INSTALLED_NOT_ON_PATH",
        isBareNameLaunchable: () => true,
      });
      const res = await request(app, "GET", API_INTEGRATIONS_CLAUDE_CLI_STATUS);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ presence: "INSTALLED_NOT_ON_PATH", bareNameLaunchable: true });
    });

    it("reports a shim-only install as not launchable", async () => {
      // The state the whole field exists for: presence says installed, the
      // launcher still can't start it.
      const app = makeApp({
        ...deps,
        detectClaudeCli: () => "INSTALLED_ON_PATH",
        isBareNameLaunchable: () => false,
      });
      const res = await request(app, "GET", API_INTEGRATIONS_CLAUDE_CLI_STATUS);
      expect(res.body).toEqual({ presence: "INSTALLED_ON_PATH", bareNameLaunchable: false });
    });

    it("is read-only: no origin gate (reachable with an evil Origin)", async () => {
      const app = makeApp({ ...deps, detectClaudeCli: () => "NOT_INSTALLED" });
      const res = await request(app, "GET", API_INTEGRATIONS_CLAUDE_CLI_STATUS, undefined, {
        Origin: "http://evil.com",
      });
      expect(res.status).toBe(200);
      expect((res.body as { presence: string }).presence).toBe("NOT_INSTALLED");
    });

    it("is LAN-reachable under TANDEM_ALLOW_UNAUTHENTICATED_LAN (no loopback gate)", async () => {
      await withEnvOverride(TANDEM_ALLOW_UNAUTHENTICATED_LAN_ENV, "1", async () => {
        const app = makeAppWithRemoteAddress(
          { ...deps, detectClaudeCli: () => "INSTALLED_ON_PATH" },
          "192.168.1.100",
        );
        const res = await request(app, "GET", API_INTEGRATIONS_CLAUDE_CLI_STATUS);
        expect(res.status).toBe(200);
      });
    });

    it("never includes a path field in the response (F6)", async () => {
      // Exact key set, not a `path` spot-check: the guarantee is that this
      // LAN-reachable route can't be widened with a filesystem path under any
      // name, so any new key has to be added here deliberately.
      const app = makeApp({
        ...deps,
        detectClaudeCli: () => "INSTALLED_NOT_ON_PATH",
        isBareNameLaunchable: () => true,
      });
      const res = await request(app, "GET", API_INTEGRATIONS_CLAUDE_CLI_STATUS);
      expect(Object.keys(res.body as object).sort()).toEqual(["bareNameLaunchable", "presence"]);
    });
  });

  describe(`GET ${API_INTEGRATIONS_OPENCODE_CLI_STATUS}`, () => {
    it("names the npm package whose install did not finish, and no path", async () => {
      const app = makeApp({
        ...deps,
        detectOpencodeCli: () => "INSTALLED_ON_PATH",
        resolveOpencodeLaunch: () => ({
          command: null,
          knownUnstartable: true,
          unfinishedInstall: "@opencode/cli",
        }),
      });
      const res = await request(app, "GET", API_INTEGRATIONS_OPENCODE_CLI_STATUS);
      expect(res.body).toEqual({
        presence: "INSTALLED_ON_PATH",
        bareNameLaunchable: false,
        unfinishedInstall: "@opencode/cli",
      });
    });

    it("says only that a working one can start, never where it is", async () => {
      const app = makeApp({
        ...deps,
        detectOpencodeCli: () => "INSTALLED_ON_PATH",
        resolveOpencodeLaunch: () => ({ command: "/home/me/opencode", knownUnstartable: false }),
      });
      const res = await request(app, "GET", API_INTEGRATIONS_OPENCODE_CLI_STATUS);
      expect(res.body).toEqual({ presence: "INSTALLED_ON_PATH", bareNameLaunchable: true });
    });
  });

  describe(`POST ${API_INTEGRATIONS_INSTALL_CLAUDE_CODE}`, () => {
    beforeEach(() => {
      _resetInstallGateForTests();
    });

    it("returns { ok, presence, bareNameLaunchable } on a successful install", async () => {
      // The field is re-probed AFTER the install, so a user who installed the
      // native .exe over a shim sees the state flip in the same response.
      const app = makeApp({
        ...deps,
        installClaudeCli: async () => "INSTALLED_NOT_ON_PATH",
        isBareNameLaunchable: () => true,
      });
      const res = await request(app, "POST", API_INTEGRATIONS_INSTALL_CLAUDE_CODE);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        ok: true,
        presence: "INSTALLED_NOT_ON_PATH",
        bareNameLaunchable: true,
      });
    });

    it("maps UnsupportedPlatformError to 400", async () => {
      const app = makeApp({
        ...deps,
        installClaudeCli: async () => {
          throw new UnsupportedPlatformError("aix");
        },
      });
      const res = await request(app, "POST", API_INTEGRATIONS_INSTALL_CLAUDE_CODE);
      expect(res.status).toBe(400);
      expect((res.body as { code: string }).code).toBe(ERROR_CODE_UNSUPPORTED_PLATFORM);
    });

    it("maps ClaudeInstallError to 500 with exitCode + stderrTail", async () => {
      const app = makeApp({
        ...deps,
        installClaudeCli: async () => {
          throw new ClaudeInstallError(7, "network unreachable");
        },
      });
      const res = await request(app, "POST", API_INTEGRATIONS_INSTALL_CLAUDE_CODE);
      expect(res.status).toBe(500);
      const body = res.body as { code: string; exitCode: number; stderrTail: string };
      expect(body.code).toBe(ERROR_CODE_INSTALL_FAILED);
      expect(body.exitCode).toBe(7);
      expect(body.stderrTail).toBe("network unreachable");
    });

    it("returns 429 for a concurrent install (mutex)", async () => {
      // Block the first install until released so the second overlaps it.
      let release!: () => void;
      const blocked = new Promise<void>((r) => {
        release = r;
      });
      const app = makeApp({
        ...deps,
        installClaudeCli: async () => {
          await blocked;
          return "INSTALLED_NOT_ON_PATH";
        },
      });

      const first = request(app, "POST", API_INTEGRATIONS_INSTALL_CLAUDE_CODE);
      // Give the first request time to acquire the mutex before the second.
      await new Promise((r) => setTimeout(r, 50));
      const second = await request(app, "POST", API_INTEGRATIONS_INSTALL_CLAUDE_CODE);
      expect(second.status).toBe(429);
      expect((second.body as { code: string }).code).toBe(ERROR_CODE_INSTALL_IN_PROGRESS);

      release();
      const firstRes = await first;
      expect(firstRes.status).toBe(200);
    });

    it("clears the mutex after a failed install (next call is not 429)", async () => {
      const app = makeApp({
        ...deps,
        installClaudeCli: async () => {
          throw new ClaudeInstallError(1, "boom");
        },
      });
      const r1 = await request(app, "POST", API_INTEGRATIONS_INSTALL_CLAUDE_CODE);
      expect(r1.status).toBe(500);
      const r2 = await request(app, "POST", API_INTEGRATIONS_INSTALL_CLAUDE_CODE);
      expect(r2.status).toBe(500); // 500 again, NOT 429 — mutex was released
    });
  });
});
