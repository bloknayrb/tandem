/**
 * Route-level tests for `src/server/launcher/api-routes.ts` (#477 PR 4b).
 *
 * Exercises: origin gate, loopback gate under TANDEM_ALLOW_UNAUTHENTICATED_LAN,
 * single-use nonce, cwd validation (PATH_REJECTED + length cap), 503 on null
 * supervisor, 429 on overlapping operations, status field redaction for
 * non-loopback callers, and the narrow workingDirectory PATCH path.
 */

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  _resetCwdPreviewInFlightForTests,
  _resetInflightForTests,
  _resetLauncherGateForTests,
  type LauncherRoutesDeps,
  registerLauncherRoutes,
} from "../../../src/server/launcher/api-routes.js";
import { ReaperNeedsDesktopAppError } from "../../../src/server/launcher/reaper-path.js";
import { SettingsNewerError } from "../../../src/server/launcher/settings.js";
import type { RespawnResult, Supervisor } from "../../../src/server/launcher/supervisor-types.js";
import { createOwnWindowPolicy } from "../../../src/server/models/own-window.js";
import { TAURI_HOSTNAME } from "../../../src/shared/constants.js";
import {
  DEFAULT_LAUNCHER_SETTINGS,
  LAUNCHER_ERROR_CONVERSATION_UNAVAILABLE,
  LAUNCHER_ERROR_NO_ACCOUNT_QUESTION,
  LAUNCHER_ERROR_OFF_NOT_SAVED,
  LAUNCHER_ERROR_REAPER_NOT_FOUND,
  type LauncherSettings,
  type LauncherSettingsPatch,
  type LauncherStandby,
  type LauncherStatus,
  type LauncherUnavailableReason,
} from "../../../src/shared/launcher/contract.js";
import { withEnvOverride } from "../../helpers/env-override.js";

const passthrough = (_req: Request, _res: Response, next: NextFunction) => next();

type WrittenIntegrationsFile = { integrations: Array<{ workingDirectory?: string }> };

interface FakeSupervisorOpts {
  running?: boolean;
  cwd?: string;
  busy?: boolean;
  relaunchHook?: (cwd?: string) => Promise<void>;
  startFreshHook?: (cwd?: string) => Promise<void>;
  /** What relaunch / start-fresh report; defaults to a spawn (#2180). */
  respawnResult?: RespawnResult;
  /** A stopped supervisor's standby (#2195). */
  standby?: LauncherStandby;
  startByUser?: () => Promise<RespawnResult>;
  updateSettings?: (patch: LauncherSettingsPatch) => Promise<LauncherSettings>;
  /** What the supervisor is acting on (#2195). */
  appliedSettings?: LauncherSettings | null;
  safetyCheckForcedOn?: boolean;
  carryOnHook?: () => void;
}

const FAKE_SESSION_ID = "11111111-1111-4111-8111-111111111111";
const FAKE_SPAWNED_AT = 1_700_000_000_000;

function makeFakeSupervisor(opts: FakeSupervisorOpts = {}): Supervisor {
  return {
    start: async () => {},
    stop: async () => {},
    relaunch: async (cwd?: string) => {
      await opts.relaunchHook?.(cwd);
      return opts.respawnResult ?? { spawned: true };
    },
    startFresh: async (cwd?: string) => {
      await opts.startFreshHook?.(cwd);
      return opts.respawnResult ?? { spawned: true };
    },
    carryOnAfterAccountSwitch: async () => {
      await opts.carryOnHook?.();
      return opts.respawnResult ?? { spawned: true };
    },
    refreshConfigured: async () => {},
    startAfterSetup: async () => "unknown" as const,
    resumeAfterLicence: async () => {},
    licenceRefusal: () => null,
    startByUser: opts.startByUser ?? (async () => ({ spawned: true })),
    updateSettings:
      opts.updateSettings ?? (async (patch) => ({ ...DEFAULT_LAUNCHER_SETTINGS, ...patch })),
    appliedSettings: () => opts.appliedSettings ?? null,
    safetyCheckForcedOn: () => opts.safetyCheckForcedOn ?? false,
    status: () =>
      opts.running
        ? {
            running: true,
            reaperPid: 12345,
            cwd: opts.cwd ?? os.homedir(),
            sessionId: FAKE_SESSION_ID,
            resuming: false,
            busy: opts.busy ?? false,
            spawnedAt: FAKE_SPAWNED_AT,
          }
        : opts.standby
          ? { running: false, standby: opts.standby }
          : { running: false },
  };
}

function makeApp(
  deps: LauncherRoutesDeps,
  options: { remoteAddress?: string } = {},
): { app: Express; tmpDir: string } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "launcher-routes-test-"));
  const app = express();
  app.use(express.json());
  if (options.remoteAddress !== undefined) {
    const addr = options.remoteAddress;
    app.use((req: Request, _res: Response, next: NextFunction) => {
      Object.defineProperty(req.socket, "remoteAddress", {
        value: addr,
        configurable: true,
      });
      next();
    });
  }
  registerLauncherRoutes(app, passthrough, deps);
  return { app, tmpDir };
}

async function request(
  app: Express,
  method: "GET" | "POST",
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
        const payload = await res.json().catch(() => null);
        resolve({ status: res.status, body: payload });
      } catch (err) {
        reject(err);
      } finally {
        server.close();
      }
    });
  });
}

function makeStubStore(): LauncherRoutesDeps["store"] {
  return {
    read: async () => ({ schemaVersion: 4, integrations: [] }),
    write: async () => {},
  } as unknown as LauncherRoutesDeps["store"];
}

const baseDeps = (
  sup: Supervisor | null,
  reason: LauncherUnavailableReason = "stdio-mode",
  store?: LauncherRoutesDeps["store"],
): LauncherRoutesDeps => ({
  getSupervisor: () => sup,
  unavailableReason: () => reason,
  startSupervisor: async () => {},
  store: store ?? makeStubStore(),
  settingsBase: fs.mkdtempSync(path.join(os.tmpdir(), "launcher-settings-base-")),
  isClaudeSessionAttached: () => false,
});

beforeEach(() => {
  _resetLauncherGateForTests();
  _resetInflightForTests();
  _resetCwdPreviewInFlightForTests();
});

afterEach(() => {
  _resetLauncherGateForTests();
  _resetInflightForTests();
});

describe("GET /api/launcher/status", () => {
  it("returns available:false when supervisor is null (stdio mode)", async () => {
    const { app } = makeApp(baseDeps(null, "stdio-mode"));
    const res = await request(app, "GET", "/api/launcher/status");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ available: false, reason: "stdio-mode" });
  });

  it("surfaces refresh failures to loopback when the supervisor is unavailable", async () => {
    const deps: LauncherRoutesDeps = {
      ...baseDeps(null, "disabled-by-env"),
      getSkillRefreshError: () => ({ code: "write-failed", message: "EACCES" }),
    };

    const { app: loopbackApp } = makeApp(deps);
    const loopback = await request(loopbackApp, "GET", "/api/launcher/status");
    expect(loopback.body).toEqual({
      available: false,
      reason: "disabled-by-env",
      skillRefresh: { code: "write-failed", message: "EACCES" },
    });

    const { app: lanApp } = makeApp(deps, { remoteAddress: "192.168.1.50" });
    const lan = await request(lanApp, "GET", "/api/launcher/status");
    expect(lan.body).toEqual({ available: false });
  });

  it("returns full status payload to loopback callers when running", async () => {
    const sup = makeFakeSupervisor({ running: true, cwd: "/home/test" });
    const { app } = makeApp(baseDeps(sup));
    const res = await request(app, "GET", "/api/launcher/status");
    expect(res.status).toBe(200);
    const body = res.body as Extract<LauncherStatus, { running: true }>;
    expect(body.available).toBe(true);
    expect(body.running).toBe(true);
    expect(body.reaperPid).toBe(12345);
    expect(body.cwd).toBe("/home/test");
    // sessionId is redacted — the real UUID never crosses the wire.
    expect(body.sessionId).toBe("<set>");
    expect(body.busy).toBe(false);
    expect(body.attached).toBe(false);
    // The exact key set: an explicit field list is what keeps `spawnedAt` and
    // any future internal field off the wire, and naming fields one by one
    // cannot catch an extra one.
    expect(Object.keys(body).sort()).toEqual(
      [
        "attached",
        "available",
        "busy",
        "cwd",
        "reaperPid",
        "resuming",
        "running",
        "sessionId",
        "skillRefresh",
      ].sort(),
    );
    expect(JSON.stringify(body)).not.toContain(FAKE_SESSION_ID);
  });

  it("asks the registry about the REAL session id and spawn time", async () => {
    const calls: Array<[string, number]> = [];
    const sup = makeFakeSupervisor({ running: true });
    const { app } = makeApp({
      ...baseDeps(sup),
      isClaudeSessionAttached: (id, since) => {
        calls.push([id, since]);
        return true;
      },
    });
    const res = await request(app, "GET", "/api/launcher/status");
    expect((res.body as Extract<LauncherStatus, { running: true }>).attached).toBe(true);
    // Not the "<set>" placeholder the wire body carries.
    expect(calls).toEqual([[FAKE_SESSION_ID, FAKE_SPAWNED_AT]]);
  });

  it("reads a throwing attachment check as not attached, without leaking the id", async () => {
    const sup = makeFakeSupervisor({ running: true });
    const { app } = makeApp({
      ...baseDeps(sup),
      isClaudeSessionAttached: (id) => {
        throw new Error(`boom ${id}`);
      },
    });
    const res = await request(app, "GET", "/api/launcher/status");
    expect(res.status).toBe(200);
    expect((res.body as Extract<LauncherStatus, { running: true }>).attached).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain(FAKE_SESSION_ID);
  });

  it("passes the supervisor's busy flag through to loopback callers", async () => {
    const sup = makeFakeSupervisor({ running: true, busy: true });
    const { app } = makeApp(baseDeps(sup));
    const res = await request(app, "GET", "/api/launcher/status");
    expect((res.body as Extract<LauncherStatus, { running: true }>).busy).toBe(true);
  });

  it("returns the minimal { available, running } shape to non-loopback callers", async () => {
    // busy and attached true so the exact-shape assertion below would catch
    // either leaking.
    const sup = makeFakeSupervisor({ running: true, busy: true });
    const { app } = makeApp(
      { ...baseDeps(sup), isClaudeSessionAttached: () => true },
      { remoteAddress: "192.168.1.50" },
    );
    const res = await request(app, "GET", "/api/launcher/status");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ available: true, running: true });
  });
});

describe("GET /api/launcher/nonce — origin + loopback gates", () => {
  it("rejects missing Origin", async () => {
    const { app } = makeApp(baseDeps(makeFakeSupervisor()));
    // Override the default Tauri origin so we can test the bad-origin branch.
    const res = await request(app, "GET", "/api/launcher/nonce", undefined, {
      Origin: "http://attacker.example",
    });
    expect(res.status).toBe(403);
  });

  it("rejects LAN under TANDEM_ALLOW_UNAUTHENTICATED_LAN=1", async () => {
    const { app } = makeApp(baseDeps(makeFakeSupervisor()), { remoteAddress: "192.168.1.50" });
    await withEnvOverride("TANDEM_ALLOW_UNAUTHENTICATED_LAN", "1", async () => {
      const res = await request(app, "GET", "/api/launcher/nonce");
      expect(res.status).toBe(403);
    });
  });

  it("issues a fresh nonce on each call", async () => {
    const { app } = makeApp(baseDeps(makeFakeSupervisor()));
    const a = (await request(app, "GET", "/api/launcher/nonce")).body as { nonce: string };
    const b = (await request(app, "GET", "/api/launcher/nonce")).body as { nonce: string };
    expect(a.nonce).not.toBe(b.nonce);
    expect(a.nonce).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});

describe("POST /api/launcher/relaunch", () => {
  it("returns 503 when supervisor is null", async () => {
    const { app } = makeApp(baseDeps(null, "disabled-by-env"));
    const nonce = (await request(app, "GET", "/api/launcher/nonce")).body as { nonce: string };
    const res = await request(app, "POST", "/api/launcher/relaunch", {
      cwd: os.homedir(),
      nonce: nonce.nonce,
    });
    expect(res.status).toBe(503);
    expect((res.body as { code: string }).code).toBe("LAUNCHER_NOT_AVAILABLE");
  });

  it("rejects missing nonce with 403", async () => {
    const { app } = makeApp(baseDeps(makeFakeSupervisor()));
    const res = await request(app, "POST", "/api/launcher/relaunch", { cwd: os.homedir() });
    expect(res.status).toBe(403);
  });

  it("rejects nonce mismatch with 403 and rotates the nonce", async () => {
    const { app } = makeApp(baseDeps(makeFakeSupervisor()));
    // Burn one nonce so a stale value is guaranteed to fail.
    await request(app, "GET", "/api/launcher/nonce");
    const res = await request(app, "POST", "/api/launcher/relaunch", {
      cwd: os.homedir(),
      nonce: "definitely-wrong-nonce-value-xyz",
    });
    expect(res.status).toBe(403);
  });

  it("rejects cwd outside the user's home with PATH_REJECTED", async () => {
    let relaunchCwd: string | undefined;
    const sup = makeFakeSupervisor({
      relaunchHook: async (cwd) => {
        relaunchCwd = cwd;
      },
    });
    const { app } = makeApp(baseDeps(sup));
    const nonce = (await request(app, "GET", "/api/launcher/nonce")).body as { nonce: string };
    // os.tmpdir() on POSIX is outside $HOME; on Windows it may not be.
    const home = fs.realpathSync(os.homedir());
    const outside = fs.realpathSync(os.tmpdir());
    const rel = path.relative(home, outside);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      const res = await request(app, "POST", "/api/launcher/relaunch", {
        cwd: outside,
        nonce: nonce.nonce,
      });
      expect(res.status).toBe(400);
      expect((res.body as { code: string }).code).toBe("PATH_REJECTED");
      expect(relaunchCwd).toBeUndefined();
    }
  });

  it("rejects oversized cwd payload with INVALID_BODY", async () => {
    const { app } = makeApp(baseDeps(makeFakeSupervisor()));
    const nonce = (await request(app, "GET", "/api/launcher/nonce")).body as { nonce: string };
    const res = await request(app, "POST", "/api/launcher/relaunch", {
      cwd: `/${"a".repeat(2000)}`,
      nonce: nonce.nonce,
    });
    expect(res.status).toBe(400);
    expect((res.body as { code: string }).code).toBe("INVALID_BODY");
  });

  it("calls supervisor.relaunch(cwd) on the happy path", async () => {
    let calledWith: string | undefined;
    const sup = makeFakeSupervisor({
      relaunchHook: async (cwd) => {
        calledWith = cwd;
      },
    });
    const { app } = makeApp(baseDeps(sup));
    const home = fs.realpathSync(os.homedir());
    const inside = fs.mkdtempSync(path.join(home, "relaunch-test-"));
    try {
      const nonce = (await request(app, "GET", "/api/launcher/nonce")).body as { nonce: string };
      const res = await request(app, "POST", "/api/launcher/relaunch", {
        cwd: inside,
        nonce: nonce.nonce,
      });
      expect(res.status).toBe(200);
      expect(calledWith).toBe(fs.realpathSync(inside));
    } finally {
      fs.rmSync(inside, { recursive: true, force: true });
    }
  });

  // Absence and garbage are different. The three tests above (PATH_REJECTED,
  // INVALID_BODY, and the happy path) are the controls that keep the pair
  // below from reading as "validation was removed" — a present cwd is still
  // fully validated; only an ABSENT one is now allowed through.
  it("accepts an omitted cwd and passes undefined to the supervisor", async () => {
    let called = false;
    let calledWith: string | undefined = "sentinel";
    const sup = makeFakeSupervisor({
      relaunchHook: async (cwd) => {
        called = true;
        calledWith = cwd;
      },
    });
    const { app } = makeApp(baseDeps(sup));
    const nonce = (await request(app, "GET", "/api/launcher/nonce")).body as { nonce: string };
    const res = await request(app, "POST", "/api/launcher/relaunch", { nonce: nonce.nonce });
    expect(res.status).toBe(200);
    // Positive control for the assertion below: the handler really ran, so
    // `undefined` means "received no cwd", not "never got called".
    expect(called).toBe(true);
    expect(calledWith).toBeUndefined();
  });

  it("still rejects a present-but-invalid cwd (cwd: 123) with INVALID_BODY", async () => {
    const { app } = makeApp(baseDeps(makeFakeSupervisor()));
    const nonce = (await request(app, "GET", "/api/launcher/nonce")).body as { nonce: string };
    const res = await request(app, "POST", "/api/launcher/relaunch", {
      cwd: 123,
      nonce: nonce.nonce,
    });
    expect(res.status).toBe(400);
    expect((res.body as { code: string }).code).toBe("INVALID_BODY");
  });

  it("echoes the cwd the supervisor actually landed in, not the requested one", async () => {
    // With cwd omittable, echoing the request field back would report `null`
    // for exactly the calls that most need an answer. The running supervisor
    // knows where it is; a distinct value proves the response came from there.
    const landed = path.join(os.homedir(), "configured-workdir");
    const sup = makeFakeSupervisor({ running: true, cwd: landed });
    const { app } = makeApp(baseDeps(sup));
    const nonce = (await request(app, "GET", "/api/launcher/nonce")).body as { nonce: string };
    const res = await request(app, "POST", "/api/launcher/relaunch", { nonce: nonce.nonce });
    expect(res.status).toBe(200);
    expect((res.body as { cwd: string }).cwd).toBe(landed);
  });

  // Drive a relaunch that throws inside the supervisor and assert the 500 body
  // carries the real reason — the old behavior returned a static "relaunch
  // failed" string, so the UI could only show "Relaunch failed: relaunch failed".
  async function relaunchThatThrows(err: Error): Promise<{ status: number; body: unknown }> {
    const sup = makeFakeSupervisor({
      relaunchHook: async () => {
        throw err;
      },
    });
    const { app } = makeApp(baseDeps(sup));
    const nonce = (await request(app, "GET", "/api/launcher/nonce")).body as { nonce: string };
    return request(app, "POST", "/api/launcher/relaunch", {
      cwd: fs.realpathSync(os.homedir()),
      nonce: nonce.nonce,
    });
  }

  it("surfaces the real error message on an unexpected failure", async () => {
    const res = await relaunchThatThrows(new Error("boom detail from supervisor"));
    expect(res.status).toBe(500);
    const body = res.body as { code: string; message: string };
    expect(body.code).toBe("INTERNAL_ERROR");
    // Detail only — the client prepends its own "Relaunch failed:" prefix, so we
    // must NOT double up the label here.
    expect(body.message).toBe("boom detail from supervisor");
    expect(body.message).not.toBe("relaunch failed");
  });

  it("does not tell an install that never had the reaper to reinstall", async () => {
    const res = await relaunchThatThrows(
      new ReaperNeedsDesktopAppError("tandem-reaper binary not found (checked /x)"),
    );
    const body = res.body as { code: string; message: string };
    expect(body.code).toBe(LAUNCHER_ERROR_REAPER_NOT_FOUND);
    expect(body.message).toContain("desktop app");
    expect(body.message).not.toMatch(/reinstall/i);
  });

  it("maps the missing-reaper throw to REAPER_NOT_FOUND with a friendly hint", async () => {
    const res = await relaunchThatThrows(
      new Error("tandem-reaper binary not found (checked /home/u/.local/tandem-reaper)"),
    );
    expect(res.status).toBe(500);
    const body = res.body as { code: string; message: string };
    expect(body.code).toBe(LAUNCHER_ERROR_REAPER_NOT_FOUND);
    expect(body.message).toMatch(/reinstall Tandem/i);
    // The raw checked path is not echoed back in the reaper-not-found case.
    expect(body.message).not.toContain("/home/u/.local");
  });

  it("bounds an oversized error message to ~300 chars", async () => {
    const res = await relaunchThatThrows(new Error("x".repeat(1000)));
    const body = res.body as { message: string };
    expect(body.message.length).toBeLessThanOrEqual(301); // 300 + ellipsis
    expect(body.message.endsWith("…")).toBe(true);
  });

  it("falls back to the route label when the error carries no message", async () => {
    const res = await relaunchThatThrows(new Error(""));
    expect(res.status).toBe(500);
    // Empty detail → the `truncated || label` fallback supplies the handler's
    // label so the toast is never a bare "Relaunch failed:".
    expect((res.body as { message: string }).message).toBe("relaunch failed");
  });
});

describe("POST /api/launcher/start-fresh", () => {
  it("rejects malformed body with 400 (and consumes the nonce)", async () => {
    const { app } = makeApp(baseDeps(makeFakeSupervisor()));
    // No nonce — should fail at the nonce gate, not the body shape gate.
    const res = await request(app, "POST", "/api/launcher/start-fresh", { cwd: os.homedir() });
    expect(res.status).toBe(403);
  });

  it("calls supervisor.startFresh() with no cwd when body omits it", async () => {
    let calledWith: string | undefined | "unset" = "unset";
    const sup = makeFakeSupervisor({
      startFreshHook: async (cwd) => {
        calledWith = cwd;
      },
    });
    const { app } = makeApp(baseDeps(sup));
    const nonce = (await request(app, "GET", "/api/launcher/nonce")).body as { nonce: string };
    const res = await request(app, "POST", "/api/launcher/start-fresh", { nonce: nonce.nonce });
    expect(res.status).toBe(200);
    expect(calledWith).toBeUndefined();
  });

  // start-fresh shares sendUnexpected with relaunch but passes its own label —
  // confirm it surfaces the real reason and maps the missing-reaper marker too
  // (start-fresh also spawns through the reaper).
  it("surfaces the real reason and maps REAPER_NOT_FOUND on failure", async () => {
    const sup = makeFakeSupervisor({
      startFreshHook: async () => {
        throw new Error("tandem-reaper binary not found (checked /opt/tandem-reaper)");
      },
    });
    const { app } = makeApp(baseDeps(sup));
    const nonce = (await request(app, "GET", "/api/launcher/nonce")).body as { nonce: string };
    const res = await request(app, "POST", "/api/launcher/start-fresh", { nonce: nonce.nonce });
    expect(res.status).toBe(500);
    const body = res.body as { code: string; message: string };
    expect(body.code).toBe(LAUNCHER_ERROR_REAPER_NOT_FOUND);
    expect(body.message).not.toBe("start-fresh failed");
  });

  // Parity with relaunch: a NON-reaper failure must surface its real detail
  // (not the static "start-fresh failed" label) — guards against start-fresh
  // ever diverging from relaunch's sendUnexpected contract.
  it("surfaces a real non-reaper error message verbatim", async () => {
    const sup = makeFakeSupervisor({
      startFreshHook: async () => {
        throw new Error("some start-fresh detail");
      },
    });
    const { app } = makeApp(baseDeps(sup));
    const nonce = (await request(app, "GET", "/api/launcher/nonce")).body as { nonce: string };
    const res = await request(app, "POST", "/api/launcher/start-fresh", { nonce: nonce.nonce });
    expect(res.status).toBe(500);
    const body = res.body as { code: string; message: string };
    expect(body.code).toBe("INTERNAL_ERROR");
    expect(body.message).toBe("some start-fresh detail");
  });
});

describe("POST /api/launcher/working-directory", () => {
  it("returns 404 when no claude-code integration exists", async () => {
    const { app } = makeApp(baseDeps(makeFakeSupervisor()));
    const res = await request(app, "POST", "/api/launcher/working-directory", {
      workingDirectory: os.homedir(),
    });
    expect(res.status).toBe(404);
    expect((res.body as { code: string }).code).toBe("NO_CLAUDE_INTEGRATION");
  });

  it("rejects non-string non-null workingDirectory with INVALID_BODY", async () => {
    const { app } = makeApp(baseDeps(makeFakeSupervisor()));
    const res = await request(app, "POST", "/api/launcher/working-directory", {
      workingDirectory: 42,
    });
    expect(res.status).toBe(400);
    expect((res.body as { code: string }).code).toBe("INVALID_BODY");
  });

  it("rejects paths outside home with PATH_REJECTED", async () => {
    const { app } = makeApp(baseDeps(makeFakeSupervisor()));
    const home = fs.realpathSync(os.homedir());
    const outside = fs.realpathSync(os.tmpdir());
    const rel = path.relative(home, outside);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      const res = await request(app, "POST", "/api/launcher/working-directory", {
        workingDirectory: outside,
      });
      expect(res.status).toBe(400);
      expect((res.body as { code: string }).code).toBe("PATH_REJECTED");
    }
  });

  it("clears workingDirectory when body is { workingDirectory: null }", async () => {
    let writtenFile: WrittenIntegrationsFile | null = null;
    const store = {
      read: async () => ({
        schemaVersion: 4 as const,
        integrations: [
          {
            kind: "claude-code" as const,
            id: "cc1",
            label: "Claude Code",
            configPath:
              process.platform === "win32" ? "C:\\Users\\t\\.claude.json" : "/home/t/.claude.json",
            transport: "http" as const,
            url: "http://127.0.0.1:3479/mcp",
            apply: "create" as const,
            workingDirectory: fs.realpathSync(os.homedir()),
          },
        ],
      }),
      write: async (file: unknown) => {
        writtenFile = file as WrittenIntegrationsFile;
      },
    } as unknown as LauncherRoutesDeps["store"];
    const { app } = makeApp(baseDeps(makeFakeSupervisor(), "stdio-mode", store));
    const res = await request(app, "POST", "/api/launcher/working-directory", {
      workingDirectory: null,
    });
    expect(res.status).toBe(200);
    // `writtenFile` is reassigned only inside the `store.write` closure, so TS's
    // control-flow analysis (which doesn't reason across closure boundaries)
    // still sees it as the narrow type `null` here and would otherwise narrow
    // `.integrations` access to `never` — hence the re-widening cast.
    const result = writtenFile as WrittenIntegrationsFile | null;
    expect(result).not.toBeNull();
    expect(result?.integrations[0].workingDirectory).toBeUndefined();
  });

  it("persists the canonical resolved path on happy path", async () => {
    let writtenFile: WrittenIntegrationsFile | null = null;
    const store = {
      read: async () => ({
        schemaVersion: 4 as const,
        integrations: [
          {
            kind: "claude-code" as const,
            id: "cc1",
            label: "Claude Code",
            configPath:
              process.platform === "win32" ? "C:\\Users\\t\\.claude.json" : "/home/t/.claude.json",
            transport: "http" as const,
            url: "http://127.0.0.1:3479/mcp",
            apply: "create" as const,
          },
        ],
      }),
      write: async (file: unknown) => {
        writtenFile = file as WrittenIntegrationsFile;
      },
    } as unknown as LauncherRoutesDeps["store"];
    const { app } = makeApp(baseDeps(makeFakeSupervisor(), "stdio-mode", store));
    const home = fs.realpathSync(os.homedir());
    const inside = fs.mkdtempSync(path.join(home, "wd-happy-test-"));
    try {
      const res = await request(app, "POST", "/api/launcher/working-directory", {
        workingDirectory: inside,
      });
      expect(res.status).toBe(200);
      const result = writtenFile as WrittenIntegrationsFile | null;
      expect(result?.integrations[0].workingDirectory).toBe(fs.realpathSync(inside));
    } finally {
      fs.rmSync(inside, { recursive: true, force: true });
    }
  });
});

// --- Review-fix tests (Group A) -------------------------------------------

describe("nonce rotation on FAILURE (T1)", () => {
  it("a failed mutating attempt rotates the live nonce — a captured pre-attempt value is invalid", async () => {
    const { app } = makeApp(baseDeps(makeFakeSupervisor()));
    // Fetch nonce A.
    const a = (await request(app, "GET", "/api/launcher/nonce")).body as { nonce: string };
    // Fetch nonce B — rotates A out. A is now stale.
    const b = (await request(app, "GET", "/api/launcher/nonce")).body as { nonce: string };
    // POST with the stale value A — must 403 (rotates again, B is now also dead).
    const r1 = await request(app, "POST", "/api/launcher/relaunch", {
      cwd: os.homedir(),
      nonce: a.nonce,
    });
    expect(r1.status).toBe(403);
    // POST with B — if rotation-on-failure is broken, this would now succeed.
    // It must 403 because the failed r1 above rotated the live nonce.
    const r2 = await request(app, "POST", "/api/launcher/relaunch", {
      cwd: os.homedir(),
      nonce: b.nonce,
    });
    expect(r2.status).toBe(403);
  });
});

describe("per-route 429 inflight gates (T2)", () => {
  // Hold the first operation in-flight via a deferred promise; assert the
  // second concurrent attempt returns 429 + LAUNCHER_IN_PROGRESS.
  function deferred(): { promise: Promise<void>; resolve: () => void } {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  it("concurrent POST /relaunch returns 429 (relaunchHook holds the gate)", async () => {
    const sup = makeFakeSupervisor();
    const gate = deferred();
    const deps: LauncherRoutesDeps = {
      ...baseDeps(sup),
      relaunchHook: () => gate.promise,
    };
    const { app } = makeApp(deps);
    const home = fs.realpathSync(os.homedir());
    const n1 = (await request(app, "GET", "/api/launcher/nonce")).body as { nonce: string };
    const inflightReq = request(app, "POST", "/api/launcher/relaunch", {
      cwd: home,
      nonce: n1.nonce,
    });
    // Allow the inflight handler to enter the try block + set inflight=true.
    await new Promise((r) => setTimeout(r, 30));
    const n2 = (await request(app, "GET", "/api/launcher/nonce")).body as { nonce: string };
    const second = await request(app, "POST", "/api/launcher/relaunch", {
      cwd: home,
      nonce: n2.nonce,
    });
    expect(second.status).toBe(429);
    expect((second.body as { code: string }).code).toBe("LAUNCHER_IN_PROGRESS");
    gate.resolve();
    await inflightReq;
  });

  it("relaunch in-flight blocks start-fresh (shared gate) but NOT working-directory", async () => {
    const sup = makeFakeSupervisor();
    const gate = deferred();
    const store = {
      read: async () => ({
        schemaVersion: 4 as const,
        integrations: [
          {
            kind: "claude-code" as const,
            id: "cc1",
            label: "Claude Code",
            configPath:
              process.platform === "win32" ? "C:\\Users\\t\\.claude.json" : "/home/t/.claude.json",
            transport: "http" as const,
            url: "http://127.0.0.1:3479/mcp",
            apply: "create" as const,
          },
        ],
      }),
      write: async () => {},
    } as unknown as LauncherRoutesDeps["store"];
    const deps: LauncherRoutesDeps = {
      ...baseDeps(sup, "stdio-mode", store),
      relaunchHook: () => gate.promise,
    };
    const { app } = makeApp(deps);
    const home = fs.realpathSync(os.homedir());
    const n1 = (await request(app, "GET", "/api/launcher/nonce")).body as { nonce: string };
    const inflightReq = request(app, "POST", "/api/launcher/relaunch", {
      cwd: home,
      nonce: n1.nonce,
    });
    await new Promise((r) => setTimeout(r, 30));
    const n2 = (await request(app, "GET", "/api/launcher/nonce")).body as { nonce: string };
    const sf = await request(app, "POST", "/api/launcher/start-fresh", { nonce: n2.nonce });
    expect(sf.status).toBe(429);
    // working-directory has its own flag — must NOT 429.
    const wd = await request(app, "POST", "/api/launcher/working-directory", {
      workingDirectory: home,
    });
    expect(wd.status).toBe(200);
    gate.resolve();
    await inflightReq;
  });
});

describe("#2180 — a supervisor with nothing to launch, and one already restarting", () => {
  function supWith(status: ReturnType<Supervisor["status"]>, result?: RespawnResult): Supervisor {
    return {
      ...makeFakeSupervisor({ respawnResult: result }),
      status: () => status,
    };
  }
  const SKILL = { code: "write-failed" as const, message: "EACCES" };

  it("not configured → unavailable/not-configured on loopback, keeping skillRefresh", async () => {
    const { app } = makeApp({
      ...baseDeps(supWith({ running: false, configured: false })),
      getSkillRefreshError: () => SKILL,
    });
    const res = await request(app, "GET", "/api/launcher/status");
    expect(res.body).toEqual({ available: false, reason: "not-configured", skillRefresh: SKILL });
  });

  it("not configured → bare unavailable off loopback", async () => {
    const { app } = makeApp(baseDeps(supWith({ running: false, configured: false })), {
      remoteAddress: "192.168.1.50",
    });
    const res = await request(app, "GET", "/api/launcher/status");
    expect(res.body).toEqual({ available: false });
  });

  it("restartPending is passed through on loopback", async () => {
    const { app } = makeApp(
      baseDeps(supWith({ running: false, lastError: "spawn-failed", restartPending: true })),
    );
    const res = await request(app, "GET", "/api/launcher/status");
    expect(res.body).toMatchObject({
      available: true,
      running: false,
      lastError: "spawn-failed",
      restartPending: true,
    });
  });

  it("restartPending outranks not-configured (a start re-plans meanwhile)", async () => {
    const { app } = makeApp(
      baseDeps(supWith({ running: false, restartPending: true, configured: false })),
    );
    const res = await request(app, "GET", "/api/launcher/status");
    expect(res.body).toMatchObject({ available: true, running: false, restartPending: true });
  });

  it("guard: restartPending is loopback-only", async () => {
    const { app } = makeApp(baseDeps(supWith({ running: false, restartPending: true })), {
      remoteAddress: "192.168.1.50",
    });
    const res = await request(app, "GET", "/api/launcher/status");
    expect(res.body).toEqual({ available: true, running: false });
  });

  for (const route of ["relaunch", "start-fresh"] as const) {
    it(`${route} with no integration answers 404 NO_CLAUDE_INTEGRATION`, async () => {
      const sup = supWith({ running: false }, { spawned: false, why: "no-integration" });
      const { app } = makeApp(baseDeps(sup));
      const nonce = (await request(app, "GET", "/api/launcher/nonce")).body as { nonce: string };
      const res = await request(app, "POST", `/api/launcher/${route}`, { nonce: nonce.nonce });
      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ code: "NO_CLAUDE_INTEGRATION" });
      expect((res.body as { message: string }).message).toContain("Connect AI");
    });

    it(`${route} with no Claude Code to start answers 409 CLAUDE_CLI_UNUSABLE (#2199)`, async () => {
      const sup = supWith({ running: false }, { spawned: false, why: "cli-unusable" });
      const { app } = makeApp(baseDeps(sup));
      const nonce = (await request(app, "GET", "/api/launcher/nonce")).body as { nonce: string };
      const res = await request(app, "POST", `/api/launcher/${route}`, { nonce: nonce.nonce });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: "CLAUDE_CLI_UNUSABLE" });
    });
  }
});

describe("loopback vs LAN redaction for running:false (T6)", () => {
  it("loopback sees lastError; non-loopback does not", async () => {
    const sup: Supervisor = {
      start: async () => {},
      stop: async () => {},
      relaunch: async () => ({ spawned: true }),
      startFresh: async () => ({ spawned: true }),
      carryOnAfterAccountSwitch: async () => ({ spawned: true }),
      refreshConfigured: async () => {},
      startAfterSetup: async () => "unknown" as const,
      resumeAfterLicence: async () => {},
      licenceRefusal: () => null,
      startByUser: async () => ({ spawned: true }),
      updateSettings: async () => DEFAULT_LAUNCHER_SETTINGS,
      appliedSettings: () => null,
      safetyCheckForcedOn: () => false,
      status: () => ({ running: false, lastError: "spawn-failed" as const }),
    };
    const { app: appLoop } = makeApp(baseDeps(sup));
    const loop = await request(appLoop, "GET", "/api/launcher/status");
    expect(loop.body).toMatchObject({
      available: true,
      running: false,
      lastError: "spawn-failed",
    });
    const { app: appLan } = makeApp(baseDeps(sup), { remoteAddress: "192.168.1.50" });
    const lan = await request(appLan, "GET", "/api/launcher/status");
    expect(lan.body).toEqual({ available: true, running: false });
    expect(lan.body).not.toHaveProperty("lastError");
  });

  it("loopback sees skillRefresh.error from the deps getter; non-loopback does not", async () => {
    const sup = makeFakeSupervisor();
    const depsWithSkill: LauncherRoutesDeps = {
      ...baseDeps(sup),
      getSkillRefreshError: () => ({ code: "write-failed", message: "EACCES" }),
    };
    const { app: appLoop } = makeApp(depsWithSkill);
    const loop = (await request(appLoop, "GET", "/api/launcher/status")).body as {
      skillRefresh?: { code: string; message: string } | null;
    };
    expect(loop.skillRefresh).toEqual({ code: "write-failed", message: "EACCES" });
    const { app: appLan } = makeApp(depsWithSkill, { remoteAddress: "192.168.1.50" });
    const lan = await request(appLan, "GET", "/api/launcher/status");
    expect(lan.body).toEqual({ available: true, running: false });
  });
});

describe("/status try/catch on supervisor throw (B4)", () => {
  it("returns 200 with lastError:'status-check-failed' when sup.status() throws (loopback)", async () => {
    const sup: Supervisor = {
      start: async () => {},
      stop: async () => {},
      relaunch: async () => ({ spawned: true }),
      startFresh: async () => ({ spawned: true }),
      carryOnAfterAccountSwitch: async () => ({ spawned: true }),
      refreshConfigured: async () => {},
      startAfterSetup: async () => "unknown" as const,
      resumeAfterLicence: async () => {},
      licenceRefusal: () => null,
      startByUser: async () => ({ spawned: true }),
      updateSettings: async () => DEFAULT_LAUNCHER_SETTINGS,
      appliedSettings: () => null,
      safetyCheckForcedOn: () => false,
      status: () => {
        throw new Error("simulated supervisor crash");
      },
    };
    const { app } = makeApp(baseDeps(sup));
    const res = await request(app, "GET", "/api/launcher/status");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      available: true,
      running: false,
      lastError: "status-check-failed",
    });
  });

  it("returns minimal LAN shape when sup.status() throws (non-loopback)", async () => {
    const sup: Supervisor = {
      start: async () => {},
      stop: async () => {},
      relaunch: async () => ({ spawned: true }),
      startFresh: async () => ({ spawned: true }),
      carryOnAfterAccountSwitch: async () => ({ spawned: true }),
      refreshConfigured: async () => {},
      startAfterSetup: async () => "unknown" as const,
      resumeAfterLicence: async () => {},
      licenceRefusal: () => null,
      startByUser: async () => ({ spawned: true }),
      updateSettings: async () => DEFAULT_LAUNCHER_SETTINGS,
      appliedSettings: () => null,
      safetyCheckForcedOn: () => false,
      status: () => {
        throw new Error("simulated");
      },
    };
    const { app } = makeApp(baseDeps(sup), { remoteAddress: "192.168.1.50" });
    const res = await request(app, "GET", "/api/launcher/status");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ available: true, running: false });
  });
});

describe("POST /api/launcher/start — autostart deferral (#1236)", () => {
  /** Deps whose supervisor starts null and flips to a fake once started, so
   * the route's own `getSupervisor() !== null` checks see real transitions. */
  function deferredDeps(
    overrides: Partial<LauncherRoutesDeps> = {},
  ): LauncherRoutesDeps & { calls: () => number } {
    let sup: Supervisor | null = null;
    let calls = 0;
    return {
      getSupervisor: () => sup,
      unavailableReason: () => "deferred-autostart",
      startSupervisor: async () => {
        calls += 1;
        sup = makeFakeSupervisor();
      },
      store: makeStubStore(),
      settingsBase: fs.mkdtempSync(path.join(os.tmpdir(), "launcher-settings-base-")),
      isClaudeSessionAttached: () => false,
      calls: () => calls,
      ...overrides,
    };
  }

  async function postStart(
    app: Express,
    body?: Record<string, unknown>,
  ): Promise<{ status: number; body: unknown }> {
    const nonce = (await request(app, "GET", "/api/launcher/nonce")).body as { nonce: string };
    return request(app, "POST", "/api/launcher/start", { nonce: nonce.nonce, ...body });
  }

  it("starts the supervisor exactly once on the happy path", async () => {
    const deps = deferredDeps();
    const { app } = makeApp(deps);
    const res = await postStart(app);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, started: true });
    expect(deps.calls()).toBe(1);
  });

  it("is idempotent once the supervisor exists", async () => {
    const deps = deferredDeps();
    const { app } = makeApp(deps);
    await postStart(app);
    const again = await postStart(app);
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ ok: true, started: false });
    // The second call must not create a second supervisor — two supervisors
    // means an orphaned reaper child that shutdown can never reap.
    expect(deps.calls()).toBe(1);
  });

  it("does NOT become an HTTP bypass of TANDEM_DISABLE_LAUNCHER=1", async () => {
    // This is the whole reason the reason check precedes the nonce check.
    const deps = deferredDeps({ unavailableReason: () => "disabled-by-env" });
    const { app } = makeApp(deps);
    const res = await postStart(app);
    expect(res.status).toBe(503);
    expect((res.body as { code: string }).code).toBe("LAUNCHER_NOT_AVAILABLE");
    expect(deps.calls()).toBe(0);
  });

  it("rejects every non-deferred reason, server-starting included (#1823)", async () => {
    // Derived from a Record over the whole enum, so a new reason fails to
    // compile here until someone decides whether the route may promote it —
    // the ADR-046 §7 kill-switch argument rests on this gate staying narrow.
    const PROMOTABLE: Record<LauncherUnavailableReason, boolean> = {
      "stdio-mode": false,
      "server-starting": false,
      "disabled-by-env": false,
      "spawn-failed": false,
      "deferred-autostart": true,
      "not-configured": false,
    };
    for (const [reason, promotable] of Object.entries(PROMOTABLE) as [
      LauncherUnavailableReason,
      boolean,
    ][]) {
      if (promotable) continue;
      const deps = deferredDeps({ unavailableReason: () => reason });
      const { app } = makeApp(deps);
      const res = await postStart(app);
      expect(res.status, `reason=${reason}`).toBe(503);
      expect(deps.calls(), `reason=${reason}`).toBe(0);
    }
  });

  it("rejects a missing nonce with 403 and never starts", async () => {
    const deps = deferredDeps();
    const { app } = makeApp(deps);
    const res = await request(app, "POST", "/api/launcher/start", {});
    expect(res.status).toBe(403);
    expect(deps.calls()).toBe(0);
  });

  it("answers a replayed nonce with the idempotent 200 once the supervisor exists, never re-starting", async () => {
    const deps = deferredDeps();
    const { app } = makeApp(deps);
    const nonce = (await request(app, "GET", "/api/launcher/nonce")).body as { nonce: string };
    await request(app, "POST", "/api/launcher/start", { nonce: nonce.nonce });
    // Same nonce again. It was consumed on first use, but the supervisor now
    // exists, and the idempotent branch answers before any nonce is read: the
    // Rust shell's once-per-presence-release post must not surface as a 403.
    const replay = await request(app, "POST", "/api/launcher/start", { nonce: nonce.nonce });
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual({ ok: true, started: false });
    expect(deps.calls()).toBe(1);
  });

  it("rejects a disallowed origin", async () => {
    const deps = deferredDeps();
    const { app } = makeApp(deps);
    const nonce = (await request(app, "GET", "/api/launcher/nonce")).body as { nonce: string };
    const res = await request(
      app,
      "POST",
      "/api/launcher/start",
      { nonce: nonce.nonce },
      { Origin: "https://evil.example.com" },
    );
    expect(res.status).toBe(403);
    expect(deps.calls()).toBe(0);
  });

  it("429s a second deferred start while the first is still starting (shared exclusion group)", async () => {
    // Both posts find the supervisor still null, so both pass the idempotent
    // branch: only the exclusion group stands between them and a double spawn.
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    const deps = deferredDeps();
    let firstInside!: () => void;
    const firstEntered = new Promise<void>((r) => {
      firstInside = r;
    });
    const realStart = deps.startSupervisor;
    let entered = 0;
    deps.startSupervisor = async () => {
      // Only the first start is held, so a missing gate fails on the
      // assertions below rather than by timing out.
      if (++entered === 1) {
        firstInside();
        await held;
      }
      await realStart();
    };
    const { app } = makeApp(deps);
    const first = postStart(app);
    // Wait until the first handler is inside startSupervisor, not a fixed time.
    await firstEntered;
    try {
      const second = await postStart(app);
      expect(second.status).toBe(429);
      expect((second.body as { code: string }).code).toBe("LAUNCHER_IN_PROGRESS");
    } finally {
      release();
    }
    expect((await first).status).toBe(200);
    expect(deps.calls()).toBe(1);
  });
});

describe("GET /api/launcher/status — reason redaction (#1236)", () => {
  it("omits reason entirely for non-loopback callers", async () => {
    // `deferred-autostart` is a presence oracle: it means the machine
    // auto-booted and nobody has opened the window yet.
    const { app } = makeApp(baseDeps(null, "deferred-autostart"), {
      remoteAddress: "192.168.1.50",
    });
    const res = await request(app, "GET", "/api/launcher/status");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ available: false });
  });

  it("omits reason off-loopback for every reason, not just the deferred one", async () => {
    for (const reason of [
      "stdio-mode",
      "server-starting",
      "disabled-by-env",
      "spawn-failed",
      "deferred-autostart",
    ] as const) {
      const { app } = makeApp(baseDeps(null, reason), { remoteAddress: "10.0.0.4" });
      const res = await request(app, "GET", "/api/launcher/status");
      expect(res.body, `reason=${reason}`).toEqual({ available: false });
    }
  });

  it("still returns reason to loopback callers", async () => {
    const { app } = makeApp(baseDeps(null, "deferred-autostart"));
    const res = await request(app, "GET", "/api/launcher/status");
    expect(res.body).toEqual({ available: false, reason: "deferred-autostart" });
  });

  it("surfaces the HTTP boot window as server-starting to loopback callers (#1823)", async () => {
    const { app } = makeApp(baseDeps(null, "server-starting"));
    const res = await request(app, "GET", "/api/launcher/status");
    expect(res.body).toEqual({ available: false, reason: "server-starting" });
  });
});

describe("POST /api/launcher/cwd-preview (#1282)", () => {
  /**
   * The gates here are deliberately unlike the mutating routes', and the tests
   * pin the differences rather than the similarities: no nonce (nothing is
   * mutated, and consuming one would rotate it out from under the relaunch the
   * user is about to confirm), a bare unconditional loopback check rather than
   * `assertLoopbackForMutation`, and no 503 (an unavailable launcher is a fine
   * answer to "is Claude in the wrong folder", and the answer is "no").
   *
   * On that middle one: the original reason was that the helper *was* a no-op
   * outside the unauthenticated-LAN opt-in — true until #1293 made it reject
   * unconditionally. The two are equivalent now, and what remains is that this
   * route mutates nothing: it is a read with the disclosure posture of
   * `/api/document/raw`, not a mutation carrying a weakened gate.
   */
  let home: string;
  let projA: string;
  let projB: string;

  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cwd-preview-route-")));
    projA = path.join(home, "alpha");
    projB = path.join(home, "beta");
    fs.mkdirSync(projA);
    fs.mkdirSync(projB);
  });

  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  /** The route resolves against the REAL `os.homedir()` (no seam on the HTTP
   * surface), so the folders under test must actually live there. */
  function underRealHome(): { dir: string; other: string; cleanup: () => void } {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), ".tandem-cwd-test-")));
    const dir = path.join(root, "alpha");
    const other = path.join(root, "beta");
    fs.mkdirSync(dir);
    fs.mkdirSync(other);
    return { dir, other, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
  }

  it("reports drift for a real home-confined folder Claude is not in", async () => {
    const { dir, other, cleanup } = underRealHome();
    try {
      const sup = makeFakeSupervisor({ running: true, cwd: other });
      const { app } = makeApp(baseDeps(sup));
      const res = await request(app, "POST", "/api/launcher/cwd-preview", { cwd: dir });
      expect(res.status).toBe(200);
      const body = res.body as { drifted: boolean; label?: string };
      expect(body.drifted).toBe(true);
      expect(body.label).toBe("alpha");
    } finally {
      cleanup();
    }
  });

  it("abbreviates against the REAL home directory on the shipping surface", async () => {
    // The route passes no `homeOverride`, so production always takes the
    // `os.homedir()` branch — which no unit test observes, because they all
    // supply the seam. This is the whole privacy claim, asserted on the surface
    // that actually ships it.
    const { dir, other, cleanup } = underRealHome();
    try {
      const sup = makeFakeSupervisor({ running: true, cwd: other });
      const { app } = makeApp(baseDeps(sup));
      const res = await request(app, "POST", "/api/launcher/cwd-preview", { cwd: dir });
      const body = res.body as { drifted: boolean; suggestedCwd: string; claudeCwd: string };
      expect(body.drifted).toBe(true);
      expect(body.suggestedCwd.startsWith("~")).toBe(true);
      expect(body.claudeCwd.startsWith("~")).toBe(true);
      expect(body.suggestedCwd).not.toContain(os.homedir());
    } finally {
      cleanup();
    }
  });

  it("sheds concurrent probes rather than queueing filesystem work", async () => {
    // `fsp.realpath` frees the event loop but holds a libuv threadpool slot for
    // the full timeout on a hung mapped drive, and takes no AbortSignal — so
    // unbounded concurrency here starves the pool that atomic saves and the
    // annotation writer share, and the symptom is saves hanging with nothing
    // pointing back at this route. Shedding costs nothing: every failure here is
    // already "no drift".
    const { dir, other, cleanup } = underRealHome();
    let release: (() => void) | null = null;
    const held = new Promise<void>((r) => {
      release = r;
    });
    let entered = 0;
    try {
      const sup = makeFakeSupervisor({ running: true, cwd: other });
      const { app } = makeApp({
        ...baseDeps(sup),
        cwdPreviewHook: async () => {
          entered += 1;
          await held;
        },
      });
      const inFlight = Array.from({ length: 8 }, () =>
        request(app, "POST", "/api/launcher/cwd-preview", { cwd: dir }),
      );
      // Give every request time to reach the gate before releasing anything.
      await new Promise((r) => setTimeout(r, 150));
      expect(
        entered,
        "more probes entered the counted region than the cap allows",
      ).toBeLessThanOrEqual(3);
      (release as (() => void) | null)?.();
      const results = await Promise.all(inFlight);
      for (const r of results) expect(r.status).toBe(200);
      // The cap releases: a later request still gets a real answer.
      const after = await request(app, "POST", "/api/launcher/cwd-preview", { cwd: dir });
      expect((after.body as { drifted: boolean }).drifted).toBe(true);
    } finally {
      (release as (() => void) | null)?.();
      cleanup();
    }
  });

  it("rejects a non-loopback caller outright", async () => {
    // The response reconstructs the launcher `cwd` that GET /status withholds
    // off-loopback, plus a second path under the user's home directory.
    const sup = makeFakeSupervisor({ running: true, cwd: projB });
    const { app } = makeApp(baseDeps(sup), { remoteAddress: "192.168.1.50" });
    const res = await request(app, "POST", "/api/launcher/cwd-preview", { cwd: projA });
    expect(res.status).toBe(403);
  });

  it("rejects a disallowed origin", async () => {
    const sup = makeFakeSupervisor({ running: true, cwd: projB });
    const { app } = makeApp(baseDeps(sup));
    const res = await request(
      app,
      "POST",
      "/api/launcher/cwd-preview",
      { cwd: projA },
      { Origin: "https://evil.example" },
    );
    expect(res.status).toBe(403);
  });

  it("needs no nonce", async () => {
    const { dir, other, cleanup } = underRealHome();
    try {
      const sup = makeFakeSupervisor({ running: true, cwd: other });
      const { app } = makeApp(baseDeps(sup));
      const res = await request(app, "POST", "/api/launcher/cwd-preview", { cwd: dir });
      expect(res.status).toBe(200);
    } finally {
      cleanup();
    }
  });

  it("does not consume the relaunch nonce", async () => {
    // A preview that rotated the nonce would break the very action it advertises:
    // the user opens the menu, the pill probes again, and their click 403s.
    const { dir, other, cleanup } = underRealHome();
    try {
      const sup = makeFakeSupervisor({ running: true, cwd: other });
      const { app } = makeApp(baseDeps(sup));
      const nonceRes = await request(app, "GET", "/api/launcher/nonce");
      const nonce = (nonceRes.body as { nonce: string }).nonce;
      await request(app, "POST", "/api/launcher/cwd-preview", { cwd: dir });
      const relaunch = await request(app, "POST", "/api/launcher/relaunch", { nonce });
      expect(relaunch.status).toBe(200);
    } finally {
      cleanup();
    }
  });

  it("400s on a non-string cwd", async () => {
    const sup = makeFakeSupervisor({ running: true, cwd: projB });
    const { app } = makeApp(baseDeps(sup));
    for (const cwd of [undefined, 42, null, { path: "x" }]) {
      const res = await request(app, "POST", "/api/launcher/cwd-preview", { cwd });
      expect(res.status, `cwd=${JSON.stringify(cwd)}`).toBe(400);
    }
  });

  it("answers 'no drift' rather than 400 for an over-length cwd", async () => {
    // An over-length path is a legitimate answer to the question asked, not a
    // caller error — and the length cap runs BEFORE path resolution in the
    // relaunch route, so answering it any other way here would re-open the
    // split-predicate gap: a preview that green-lights what the action rejects.
    const sup = makeFakeSupervisor({ running: true, cwd: projB });
    const { app } = makeApp(baseDeps(sup));
    const res = await request(app, "POST", "/api/launcher/cwd-preview", {
      cwd: `/${"x".repeat(4096)}`,
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ drifted: false });
  });

  // Both of these use a folder that WOULD drift (`underRealHome`), so a pass
  // proves the launcher-state gate specifically. Handing them a path that is
  // outside home on some hosts would make them pass for the wrong reason there.
  it("answers 'no drift' rather than 503 when the launcher is unavailable", async () => {
    const { dir, cleanup } = underRealHome();
    try {
      const { app } = makeApp(baseDeps(null, "stdio-mode"));
      const res = await request(app, "POST", "/api/launcher/cwd-preview", { cwd: dir });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ drifted: false });
    } finally {
      cleanup();
    }
  });

  it("answers 'no drift' when the launcher is available but stopped", async () => {
    const { dir, cleanup } = underRealHome();
    try {
      const sup = makeFakeSupervisor({ running: false });
      const { app } = makeApp(baseDeps(sup));
      const res = await request(app, "POST", "/api/launcher/cwd-preview", { cwd: dir });
      expect(res.body).toEqual({ drifted: false });
    } finally {
      cleanup();
    }
  });

  it("collapses a path outside home to the same 'no drift' answer", async () => {
    // Indistinguishable from every other no-case by design: a client that could
    // tell "outside home" from "same folder" would have a probe for what exists
    // under the user's home directory.
    //
    // The filesystem root, not `os.tmpdir()` — on Windows the temp directory
    // lives under `%LOCALAPPDATA%\Temp`, i.e. INSIDE home, so a tmpdir-based
    // "outside home" fixture asserts the opposite of its name there. It did,
    // until this test failed and said so.
    const outside = path.parse(os.homedir()).root;
    const sup = makeFakeSupervisor({ running: true, cwd: projB });
    const { app } = makeApp(baseDeps(sup));
    const res = await request(app, "POST", "/api/launcher/cwd-preview", { cwd: outside });
    expect(res.body).toEqual({ drifted: false });
  });

  it("honours the bundled-doc exclusion", async () => {
    const { dir, other, cleanup } = underRealHome();
    try {
      const sup = makeFakeSupervisor({ running: true, cwd: other });
      const { app } = makeApp({ ...baseDeps(sup), bundledDocDirs: [dir] });
      const res = await request(app, "POST", "/api/launcher/cwd-preview", { cwd: dir });
      expect(res.body).toEqual({ drifted: false });
    } finally {
      cleanup();
    }
  });

  it("answers 'no drift' rather than 500 when the supervisor's status throws", async () => {
    const { dir, cleanup } = underRealHome();
    try {
      const sup = {
        ...makeFakeSupervisor({ running: true }),
        status: () => {
          throw new Error("boom");
        },
      } as unknown as Supervisor;
      const { app } = makeApp(baseDeps(sup));
      const res = await request(app, "POST", "/api/launcher/cwd-preview", { cwd: dir });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ drifted: false });
    } finally {
      cleanup();
    }
  });
});

// --- #2195 --------------------------------------------------------------------

async function freshNonce(app: Express): Promise<string> {
  return ((await request(app, "GET", "/api/launcher/nonce")).body as { nonce: string }).nonce;
}

/** A raw request with an arbitrary content type — `request` always sends JSON. */
async function rawPost(
  app: Express,
  url: string,
  body: string,
  contentType: string,
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1", async () => {
      const address = server.address();
      if (typeof address !== "object" || address === null) {
        server.close();
        reject(new Error("no address"));
        return;
      }
      try {
        const res = await fetch(`http://127.0.0.1:${address.port}${url}`, {
          method: "POST",
          headers: { Origin: `http://${TAURI_HOSTNAME}`, "content-type": contentType },
          body,
        });
        resolve({ status: res.status, body: await res.json().catch(() => null) });
      } catch (err) {
        reject(err);
      } finally {
        server.close();
      }
    });
  });
}

describe("GET /api/launcher/status — standby (#2195)", () => {
  it("reports standby to loopback callers", async () => {
    const { app } = makeApp(baseDeps(makeFakeSupervisor({ standby: "off" })));
    const res = await request(app, "GET", "/api/launcher/status");
    expect(res.body).toMatchObject({ available: true, running: false, standby: "off" });
    expect((res.body as Record<string, unknown>).restartPending).toBeUndefined();
  });

  it("withholds standby from non-loopback callers", async () => {
    const { app } = makeApp(baseDeps(makeFakeSupervisor({ standby: "idle" })), {
      remoteAddress: "192.168.1.50",
    });
    const res = await request(app, "GET", "/api/launcher/status");
    expect(res.body).toEqual({ available: true, running: false });
  });

  it.each([
    ["the plain stopped shape", {}],
    ["a start under way", { restartPending: true as const }],
  ])("passes startsOnMessage to loopback callers beside %s (#2196)", async (_label, extra) => {
    const sup: Supervisor = {
      ...makeFakeSupervisor(),
      status: () => ({ running: false, standby: "off", startsOnMessage: true, ...extra }),
    };
    const { app } = makeApp(baseDeps(sup));
    const res = await request(app, "GET", "/api/launcher/status");
    expect(res.body).toMatchObject({ standby: "off", startsOnMessage: true });
  });

  it.each([
    [
      "a running child",
      {
        running: true,
        reaperPid: 1,
        cwd: "/x",
        sessionId: "s",
        resuming: false,
        busy: false,
        spawnedAt: 1,
        greetingLate: true,
      },
    ],
    [
      "a stopped one (a sign-in stop)",
      { running: false, lastError: "needs-login", greetingLate: true },
    ],
  ] as const)("passes greetingLate to loopback callers beside %s (#2197)", async (_l, st) => {
    const sup: Supervisor = { ...makeFakeSupervisor(), status: () => st as never };
    const loop = await request(makeApp(baseDeps(sup)).app, "GET", "/api/launcher/status");
    expect(loop.body).toMatchObject({ greetingLate: true });
    const lan = await request(
      makeApp(baseDeps(sup), { remoteAddress: "192.168.1.50" }).app,
      "GET",
      "/api/launcher/status",
    );
    expect(lan.body).not.toHaveProperty("greetingLate");
  });

  // Bryan, 2026-11-27, "401 only signs out (Recommended)": a 403 keeps the
  // child running and is surfaced as `accessDenied`, loopback-only.
  it("passes accessDenied to loopback callers beside a running child, never to the LAN", async () => {
    const running = {
      running: true,
      reaperPid: 1,
      cwd: "/x",
      sessionId: "s",
      resuming: false,
      busy: false,
      spawnedAt: 1,
    } as const;
    const denied: Supervisor = {
      ...makeFakeSupervisor(),
      status: () => ({ ...running, accessDenied: true }),
    };
    const loop = await request(makeApp(baseDeps(denied)).app, "GET", "/api/launcher/status");
    expect(loop.body).toMatchObject({ running: true, accessDenied: true });
    const lan = await request(
      makeApp(baseDeps(denied), { remoteAddress: "192.168.1.50" }).app,
      "GET",
      "/api/launcher/status",
    );
    expect(lan.body).toEqual({ available: true, running: true });
    const fine: Supervisor = { ...makeFakeSupervisor(), status: () => running };
    const clean = await request(makeApp(baseDeps(fine)).app, "GET", "/api/launcher/status");
    expect(clean.body).not.toHaveProperty("accessDenied");
  });

  const IGNORED = { reason: "outside-home", workingDirectory: "/mnt/projects" } as const;
  it.each([
    [
      "a running child",
      {
        running: true,
        reaperPid: 1,
        cwd: "/home/me",
        sessionId: "s",
        resuming: false,
        busy: false,
        spawnedAt: 1,
        workingDirectoryIgnored: IGNORED,
      },
    ],
    ["a stopped one", { running: false, workingDirectoryIgnored: IGNORED }],
    [
      "a restart under way",
      { running: false, restartPending: true, workingDirectoryIgnored: IGNORED },
    ],
  ] as const)(
    "passes workingDirectoryIgnored to loopback callers only, beside %s (#1822)",
    async (_l, st) => {
      const sup: Supervisor = { ...makeFakeSupervisor(), status: () => st as never };
      const loop = await request(makeApp(baseDeps(sup)).app, "GET", "/api/launcher/status");
      expect((loop.body as { workingDirectoryIgnored?: unknown }).workingDirectoryIgnored).toEqual(
        IGNORED,
      );
      const lan = await request(
        makeApp(baseDeps(sup), { remoteAddress: "192.168.1.50" }).app,
        "GET",
        "/api/launcher/status",
      );
      expect(lan.body).not.toHaveProperty("workingDirectoryIgnored");
      expect(JSON.stringify(lan.body)).not.toContain("/mnt/projects");
    },
  );

  it("omits workingDirectoryIgnored when the saved folder was honoured (#1822)", async () => {
    const sup: Supervisor = {
      ...makeFakeSupervisor(),
      status: () =>
        ({
          running: true,
          reaperPid: 1,
          cwd: "/home/me/project",
          sessionId: "s",
          resuming: false,
          busy: false,
          spawnedAt: 1,
        }) as never,
    };
    const loop = await request(makeApp(baseDeps(sup)).app, "GET", "/api/launcher/status");
    expect(loop.body).not.toHaveProperty("workingDirectoryIgnored");
  });

  it("withholds startsOnMessage from non-loopback callers (#2196)", async () => {
    const sup: Supervisor = {
      ...makeFakeSupervisor(),
      status: () => ({ running: false, standby: "off", startsOnMessage: true }),
    };
    const { app } = makeApp(baseDeps(sup), { remoteAddress: "192.168.1.50" });
    const res = await request(app, "GET", "/api/launcher/status");
    expect(res.body).toEqual({ available: true, running: false });
  });

  it("not-configured outranks standby", async () => {
    const sup: Supervisor = {
      ...makeFakeSupervisor(),
      status: () => ({ running: false, configured: false, standby: "awaiting-start" }),
    };
    const { app } = makeApp(baseDeps(sup));
    const res = await request(app, "GET", "/api/launcher/status");
    expect(res.body).toEqual({ available: false, reason: "not-configured" });
  });
});

describe("GET /api/launcher/settings (#2195)", () => {
  it("answers the defaults with no file, even with no supervisor", async () => {
    const { app } = makeApp(baseDeps(null, "deferred-autostart"));
    const res = await request(app, "GET", "/api/launcher/settings");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ settings: DEFAULT_LAUNCHER_SETTINGS });
  });

  it("marks a newer file read-only", async () => {
    const deps = baseDeps(null);
    fs.writeFileSync(
      path.join(deps.settingsBase, "launcher-settings.json"),
      JSON.stringify({ version: 2, startMode: "off" }),
    );
    const { app } = makeApp(deps);
    const res = await request(app, "GET", "/api/launcher/settings");
    expect(res.body).toEqual({
      settings: { ...DEFAULT_LAUNCHER_SETTINGS, startMode: "off" },
      readOnly: true,
    });
  });

  it("is loopback-only", async () => {
    const { app } = makeApp(baseDeps(null), { remoteAddress: "192.168.1.50" });
    const res = await request(app, "GET", "/api/launcher/settings");
    expect(res.status).toBe(403);
  });

  it("answers a same-origin read, which a browser sends with no Origin header", async () => {
    const { app } = makeApp(baseDeps(null));
    // `request` always sets Origin; a raw fetch here leaves it off, as the npm
    // build's own editor does.
    const res = await new Promise<{ status: number }>((resolve, reject) => {
      const server = app.listen(0, "127.0.0.1", async () => {
        const address = server.address();
        if (typeof address !== "object" || address === null) return reject(new Error("no address"));
        try {
          const r = await fetch(`http://127.0.0.1:${address.port}/api/launcher/settings`);
          resolve({ status: r.status });
        } catch (err) {
          reject(err);
        } finally {
          server.close();
        }
      });
    });
    expect(res.status).toBe(200);
  });

  it("marks an unreadable file, so Settings does not present the fallback as a saved choice", async () => {
    const deps = baseDeps(null);
    fs.writeFileSync(path.join(deps.settingsBase, "launcher-settings.json"), "{ truncated");
    const { app } = makeApp(deps);
    const res = await request(app, "GET", "/api/launcher/settings");
    expect(res.body).toMatchObject({ unreadable: true, settings: { startMode: "on-click" } });
    expect(res.body).not.toHaveProperty("keptLastGood");
  });

  it("an unreadable file shows what the supervisor is acting on, not the fallback", async () => {
    const applied = {
      startMode: "auto",
      lifetime: "idle",
      idleMinutes: 10,
      skipSafetyCheck: false,
    } as const;
    const deps = baseDeps(makeFakeSupervisor({ appliedSettings: applied }));
    fs.writeFileSync(path.join(deps.settingsBase, "launcher-settings.json"), "{ truncated");
    const { app } = makeApp(deps);
    const res = await request(app, "GET", "/api/launcher/settings");
    expect(res.body).toEqual({ settings: applied, unreadable: true, keptLastGood: true });
  });

  it("a safety check turned back on but not saved reads as on, whatever the file says", async () => {
    const deps = baseDeps(makeFakeSupervisor({ safetyCheckForcedOn: true }));
    fs.writeFileSync(
      path.join(deps.settingsBase, "launcher-settings.json"),
      JSON.stringify({ version: 1, ...DEFAULT_LAUNCHER_SETTINGS, skipSafetyCheck: true }),
    );
    const { app } = makeApp(deps);
    const res = await request(app, "GET", "/api/launcher/settings");
    expect(res.body).toEqual({
      settings: { ...DEFAULT_LAUNCHER_SETTINGS, skipSafetyCheck: false },
    });
  });

  it("a readable file is answered from the file, whatever the supervisor last read", async () => {
    const deps = baseDeps(
      makeFakeSupervisor({
        appliedSettings: {
          startMode: "auto",
          lifetime: "idle",
          idleMinutes: 10,
          skipSafetyCheck: false,
        },
      }),
    );
    const { app } = makeApp(deps);
    const res = await request(app, "GET", "/api/launcher/settings");
    expect(res.body).toEqual({ settings: DEFAULT_LAUNCHER_SETTINGS });
  });
});

describe("POST /api/launcher/settings (#2195)", () => {
  it("routes the patch through the supervisor when there is one", async () => {
    const patches: LauncherSettingsPatch[] = [];
    const sup = makeFakeSupervisor({
      updateSettings: async (patch) => {
        patches.push(patch);
        return { ...DEFAULT_LAUNCHER_SETTINGS, ...patch };
      },
    });
    const { app } = makeApp(baseDeps(sup));
    const res = await request(app, "POST", "/api/launcher/settings", {
      nonce: await freshNonce(app),
      patch: { startMode: "off" },
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      settings: { ...DEFAULT_LAUNCHER_SETTINGS, startMode: "off" },
    });
    expect(patches).toEqual([{ startMode: "off" }]);
  });

  it("writes the file directly with no supervisor, and never starts one", async () => {
    let started = 0;
    const deps: LauncherRoutesDeps = {
      ...baseDeps(null, "disabled-by-env"),
      startSupervisor: async () => {
        started += 1;
      },
    };
    const { app } = makeApp(deps);
    const res = await request(app, "POST", "/api/launcher/settings", {
      nonce: await freshNonce(app),
      patch: { lifetime: "idle", idleMinutes: 5 },
    });
    expect(res.status).toBe(200);
    expect(
      JSON.parse(fs.readFileSync(path.join(deps.settingsBase, "launcher-settings.json"), "utf8")),
    ).toEqual({
      version: 1,
      startMode: "auto",
      lifetime: "idle",
      idleMinutes: 5,
      skipSafetyCheck: false,
    });
    expect(started).toBe(0);
  });

  it("requires the single-use nonce", async () => {
    const { app } = makeApp(baseDeps(makeFakeSupervisor()));
    const missing = await request(app, "POST", "/api/launcher/settings", {
      patch: { startMode: "off" },
    });
    expect(missing.status).toBe(403);
    const nonce = await freshNonce(app);
    await request(app, "POST", "/api/launcher/settings", { nonce, patch: { startMode: "off" } });
    const replay = await request(app, "POST", "/api/launcher/settings", {
      nonce,
      patch: { startMode: "off" },
    });
    expect(replay.status).toBe(403);
  });

  it.each([
    [{ startMode: "sometimes" }],
    [{}],
    [{ idleMinutes: 0 }],
    [{ startMode: "auto", lifetime: "always", idleMinutes: 30, version: 9 }],
  ])("rejects the patch %j with 400", async (patch) => {
    const { app } = makeApp(baseDeps(makeFakeSupervisor()));
    const res = await request(app, "POST", "/api/launcher/settings", {
      nonce: await freshNonce(app),
      patch,
    });
    expect(res.status).toBe(400);
    expect((res.body as { code: string }).code).toBe("INVALID_BODY");
  });

  it("a text/plain simple request changes nothing", async () => {
    let calls = 0;
    const sup = makeFakeSupervisor({
      updateSettings: async () => {
        calls += 1;
        return DEFAULT_LAUNCHER_SETTINGS;
      },
    });
    const { app } = makeApp(baseDeps(sup));
    const res = await rawPost(
      app,
      "/api/launcher/settings",
      JSON.stringify({ patch: { startMode: "off" } }),
      "text/plain",
    );
    expect(res.status).toBe(400);
    expect(calls).toBe(0);
  });

  it("an Off that stopped Claude but could not be saved says so, not 'couldn't turn off'", async () => {
    const sup = makeFakeSupervisor({
      updateSettings: async () => {
        throw new SettingsNewerError();
      },
    });
    const { app } = makeApp(baseDeps(sup));
    const res = await request(app, "POST", "/api/launcher/settings", {
      nonce: await freshNonce(app),
      patch: { startMode: "off" },
    });
    expect(res.status).toBe(409);
    expect((res.body as { code: string }).code).toBe(LAUNCHER_ERROR_OFF_NOT_SAVED);
    // Any other patch that fails to save is the plain refusal.
    // (and see the next test for a supervisor that appears mid-save)
    const other = await request(app, "POST", "/api/launcher/settings", {
      nonce: await freshNonce(app),
      patch: { lifetime: "idle" },
    });
    expect((other.body as { code: string }).code).toBe("LAUNCHER_SETTINGS_NEWER");
  });

  it("an Off saved with no supervisor never claims 'off now', even if one appears mid-save", async () => {
    const deps = baseDeps(null);
    fs.writeFileSync(
      path.join(deps.settingsBase, "launcher-settings.json"),
      JSON.stringify({ version: 2, startMode: "auto" }),
    );
    let calls = 0;
    const sup = makeFakeSupervisor();
    const { app } = makeApp({ ...deps, getSupervisor: () => (calls++ === 0 ? null : sup) });
    const res = await request(app, "POST", "/api/launcher/settings", {
      nonce: await freshNonce(app),
      patch: { startMode: "off" },
    });
    expect((res.body as { code: string }).code).toBe("LAUNCHER_SETTINGS_NEWER");
  });

  it("answers 409 rather than overwriting a file a newer Tandem wrote", async () => {
    const deps = baseDeps(null);
    const file = path.join(deps.settingsBase, "launcher-settings.json");
    const raw = JSON.stringify({ version: 2, startMode: "off" });
    fs.writeFileSync(file, raw);
    const { app } = makeApp(deps);
    const res = await request(app, "POST", "/api/launcher/settings", {
      nonce: await freshNonce(app),
      patch: { startMode: "auto" },
    });
    expect(res.status).toBe(409);
    expect((res.body as { code: string }).code).toBe("LAUNCHER_SETTINGS_NEWER");
    expect(fs.readFileSync(file, "utf8")).toBe(raw);
  });

  it("is refused off-loopback", async () => {
    const { app } = makeApp(baseDeps(makeFakeSupervisor()), { remoteAddress: "192.168.1.50" });
    const res = await request(app, "POST", "/api/launcher/settings", {
      nonce: "x",
      patch: { startMode: "off" },
    });
    expect(res.status).toBe(403);
  });
});

describe("POST /api/launcher/start — the Start control (userInitiated, #2195)", () => {
  it("starts an existing supervisor's Claude through startByUser", async () => {
    let calls = 0;
    const sup = makeFakeSupervisor({
      standby: "awaiting-start",
      startByUser: async () => {
        calls += 1;
        return { spawned: true };
      },
    });
    const { app } = makeApp(baseDeps(sup));
    const res = await request(app, "POST", "/api/launcher/start", {
      nonce: await freshNonce(app),
      userInitiated: true,
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, started: true });
    expect(calls).toBe(1);
  });

  it("without userInitiated the answer is unchanged and nothing starts", async () => {
    let calls = 0;
    const sup = makeFakeSupervisor({
      startByUser: async () => {
        calls += 1;
        return { spawned: true };
      },
    });
    const { app } = makeApp(baseDeps(sup));
    const res = await request(app, "POST", "/api/launcher/start", {});
    expect(res.body).toEqual({ ok: true, started: false });
    const plain = await rawPost(
      app,
      "/api/launcher/start",
      JSON.stringify({ userInitiated: true }),
      "text/plain",
    );
    expect(plain.body).toEqual({ ok: true, started: false });
    expect(calls).toBe(0);
  });

  it("requires a fresh nonce, and a replay is refused", async () => {
    const { app } = makeApp(baseDeps(makeFakeSupervisor()));
    const missing = await request(app, "POST", "/api/launcher/start", { userInitiated: true });
    expect(missing.status).toBe(403);
    const nonce = await freshNonce(app);
    await request(app, "POST", "/api/launcher/start", { nonce, userInitiated: true });
    const replay = await request(app, "POST", "/api/launcher/start", {
      nonce,
      userInitiated: true,
    });
    expect(replay.status).toBe(403);
  });

  it("answers 404 when there is no integration to start", async () => {
    const sup = makeFakeSupervisor({
      startByUser: async () => ({ spawned: false, why: "no-integration" }),
    });
    const { app } = makeApp(baseDeps(sup));
    const res = await request(app, "POST", "/api/launcher/start", {
      nonce: await freshNonce(app),
      userInitiated: true,
    });
    expect(res.status).toBe(404);
    expect((res.body as { code: string }).code).toBe("NO_CLAUDE_INTEGRATION");
  });

  it("answers 409 when there is no Claude Code to start (#2199)", async () => {
    const sup = makeFakeSupervisor({
      startByUser: async () => ({ spawned: false, why: "cli-unusable" }),
    });
    const { app } = makeApp(baseDeps(sup));
    const res = await request(app, "POST", "/api/launcher/start", {
      nonce: await freshNonce(app),
      userInitiated: true,
    });
    expect(res.status).toBe(409);
    expect((res.body as { code: string }).code).toBe("CLAUDE_CLI_UNUSABLE");
  });

  it("is still no bypass of TANDEM_DISABLE_LAUNCHER=1", async () => {
    let started = 0;
    const deps: LauncherRoutesDeps = {
      ...baseDeps(null, "disabled-by-env"),
      startSupervisor: async () => {
        started += 1;
      },
    };
    const { app } = makeApp(deps);
    const res = await request(app, "POST", "/api/launcher/start", {
      nonce: await freshNonce(app),
      userInitiated: true,
    });
    expect(res.status).toBe(503);
    expect(started).toBe(0);
  });

  it("joins the relaunch exclusion group: a concurrent relaunch gets 429", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sup = makeFakeSupervisor({
      startByUser: async () => {
        await held;
        return { spawned: true };
      },
    });
    const { app } = makeApp(baseDeps(sup));
    const startNonce = await freshNonce(app);
    const pending = request(app, "POST", "/api/launcher/start", {
      nonce: startNonce,
      userInitiated: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const relaunch = await request(app, "POST", "/api/launcher/relaunch", {
      nonce: await freshNonce(app),
    });
    expect(relaunch.status).toBe(429);
    release();
    expect((await pending).status).toBe(200);
  });
});

describe("GET /api/launcher/nonce — a same-origin browser read (#2195)", () => {
  async function nonceWith(app: Express, headers: Record<string, string>): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = app.listen(0, "127.0.0.1", async () => {
        const address = server.address();
        if (typeof address !== "object" || address === null) return reject(new Error("no address"));
        // node:http, not fetch: undici sets its own `Sec-Fetch-Mode: cors`,
        // which would hide the mode half of the check.
        const req = http.get(
          { host: "127.0.0.1", port: address.port, path: "/api/launcher/nonce", headers },
          (res) => {
            res.resume();
            res.on("end", () => {
              server.close();
              resolve(res.statusCode ?? 0);
            });
          },
        );
        req.on("error", (err) => {
          server.close();
          reject(err);
        });
      });
    });
  }

  // What Chromium sends for a script's same-origin `fetch()` (measured 2026-10-14).
  const sameOriginFetch = {
    "Sec-Fetch-Site": "same-origin",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Dest": "empty",
  };

  it("issues one for a same-origin GET, which carries no Origin (the npm build's editor)", async () => {
    const { app } = makeApp(baseDeps(makeFakeSupervisor()));
    expect(await nonceWith(app, sameOriginFetch)).toBe(200);
  });

  // A document opened in the npm build's editor can make the app load its own
  // origin (CSP `img-src 'self'`); none of these may rotate the nonce.
  it.each([
    ["a same-origin <img>", { "Sec-Fetch-Mode": "no-cors", "Sec-Fetch-Dest": "image" }],
    ["a same-origin iframe", { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "iframe" }],
    ["a same-origin link", { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" }],
    ["a same-origin GET with no mode or destination", {}],
    // Both say dest `empty`: they pin the MODE half, the one a
    // "simplification" to a dest-only check would drop.
    [
      "a prefetch or ping (no-cors, empty)",
      { "Sec-Fetch-Mode": "no-cors", "Sec-Fetch-Dest": "empty" },
    ],
    ["a download (navigate, empty)", { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "empty" }],
  ])("refuses %s, which also carries no Origin", async (_l, rest) => {
    const { app } = makeApp(baseDeps(makeFakeSupervisor()));
    expect(await nonceWith(app, { "Sec-Fetch-Site": "same-origin", ...rest })).toBe(403);
  });

  it("still refuses a cross-site request with no Origin (an <img> probe cannot rotate it)", async () => {
    const { app } = makeApp(baseDeps(makeFakeSupervisor()));
    expect(await nonceWith(app, { "Sec-Fetch-Site": "cross-site" })).toBe(403);
    expect(await nonceWith(app, {})).toBe(403);
  });

  it("still refuses a foreign Origin, whatever Sec-Fetch-Site says", async () => {
    const { app } = makeApp(baseDeps(makeFakeSupervisor()));
    expect(await nonceWith(app, { Origin: "https://evil.example", ...sameOriginFetch })).toBe(403);
  });
});

describe("GET /api/launcher/status — the failed bind and the bound transports (#2358 PR 3b-2e1)", () => {
  /** A supervisor whose `status()` answers exactly `raw`. */
  function supWith(raw: ReturnType<Supervisor["status"]>): Supervisor {
    return { ...makeFakeSupervisor(), status: () => raw };
  }
  const RUNNING = {
    running: true as const,
    reaperPid: 12345,
    cwd: "/home/test",
    sessionId: FAKE_SESSION_ID,
    resuming: false,
    busy: false,
    spawnedAt: FAKE_SPAWNED_AT,
  };

  it("passes `bindFailed` to loopback on the running, stopped and restarting arms", async () => {
    for (const raw of [
      { ...RUNNING, bindFailed: true as const },
      { running: false as const, standby: "off" as const, bindFailed: true as const },
      { running: false as const, lastError: "circuit-open" as const, bindFailed: true as const },
      { running: false as const, restartPending: true as const, bindFailed: true as const },
    ]) {
      const { app } = makeApp(baseDeps(supWith(raw)));
      const res = await request(app, "GET", "/api/launcher/status");
      expect(res.body).toMatchObject({ available: true, bindFailed: true });
    }
  });

  it("never sends `bindFailed` off-loopback, nor when the supervisor does not report it", async () => {
    const failed = supWith({ ...RUNNING, bindFailed: true });
    const { app: lan } = makeApp(baseDeps(failed), { remoteAddress: "192.168.1.50" });
    expect((await request(lan, "GET", "/api/launcher/status")).body).toEqual({
      available: true,
      running: true,
    });
    const { app } = makeApp(baseDeps(supWith(RUNNING)));
    expect((await request(app, "GET", "/api/launcher/status")).body).not.toHaveProperty(
      "bindFailed",
    );
  });

  it("sends the bound transports to loopback by kind alone, dropping anything else a row carries", async () => {
    const sup = supWith(RUNNING);
    const { app } = makeApp({
      ...baseDeps(sup),
      boundTransports: () =>
        [
          { kind: "bridge", mcpSessionId: "0f0e0d0c-aaaa-4bbb-8ccc-123456789abc" },
          { kind: "direct-http", ownerId: "claude:abc", handle: `th_${"A".repeat(32)}` },
          { kind: "mystery" },
        ] as unknown as ReturnType<NonNullable<LauncherRoutesDeps["boundTransports"]>>,
    });
    const res = await request(app, "GET", "/api/launcher/status");
    const body = res.body as Extract<LauncherStatus, { running: true }>;
    expect(body.boundTransports).toEqual([{ kind: "bridge" }, { kind: "direct-http" }]);
    const wire = JSON.stringify(res.body);
    expect(wire).not.toMatch(/th_/);
    expect(wire).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/i);
    expect(wire).not.toMatch(/claude:|http:/);
    expect(wire).not.toContain("mystery");
  });

  it("sends no `boundTransports` when the list is empty, undefined (dark), throws, or the caller is off-loopback", async () => {
    const sup = supWith(RUNNING);
    for (const boundTransports of [
      () => [],
      () => undefined,
      () => {
        throw new Error("boom");
      },
    ]) {
      const { app } = makeApp({ ...baseDeps(sup), boundTransports });
      const res = await request(app, "GET", "/api/launcher/status");
      expect(res.status).toBe(200);
      expect(res.body).not.toHaveProperty("boundTransports");
    }
    const { app: lan } = makeApp(
      { ...baseDeps(sup), boundTransports: () => [{ kind: "bridge" }] },
      { remoteAddress: "192.168.1.50" },
    );
    expect((await request(lan, "GET", "/api/launcher/status")).body).toEqual({
      available: true,
      running: true,
    });
  });

  it("a null or non-object row is dropped, never a 500 (the status survives a malformed dep)", async () => {
    const sup = supWith(RUNNING);
    const { app } = makeApp({
      ...baseDeps(sup),
      boundTransports: () =>
        [null, 7, "bridge", { kind: "bridge" }] as unknown as ReturnType<
          NonNullable<LauncherRoutesDeps["boundTransports"]>
        >,
    });
    const res = await request(app, "GET", "/api/launcher/status");
    expect(res.status).toBe(200);
    expect((res.body as { boundTransports?: unknown }).boundTransports).toEqual([
      { kind: "bridge" },
    ]);
  });

  it("sends no `boundTransports` on a stopped arm, even when the dep answers rows", async () => {
    const { app } = makeApp({
      ...baseDeps(supWith({ running: false })),
      boundTransports: () => [{ kind: "bridge" }],
    });
    expect((await request(app, "GET", "/api/launcher/status")).body).not.toHaveProperty(
      "boundTransports",
    );
  });
});

describe("Tandem's own window decides (#2727, #2387)", () => {
  // As a desktop sidecar: `request`'s default Origin is the app's window. A
  // page on another port of this computer passes the shared origin gate.
  const ownWindow = createOwnWindowPolicy({ getBound: () => null, desktop: true });
  const OTHER_PAGE = { Origin: "http://127.0.0.1:8080" };

  async function carryOn(
    opts: FakeSupervisorOpts,
    extra: { body?: object; headers?: Record<string, string>; policy?: boolean } = {},
  ) {
    const calls: string[] = [];
    const sup = makeFakeSupervisor({
      carryOnHook: () => calls.push("carry-on"),
      relaunchHook: async () => {
        calls.push("relaunch");
      },
      ...opts,
    });
    const deps = baseDeps(sup);
    const { app } = makeApp(extra.policy === false ? deps : { ...deps, ownWindow });
    const res = await request(
      app,
      "POST",
      "/api/launcher/relaunch",
      { nonce: await freshNonce(app), allowAccountSwitch: true, ...extra.body },
      extra.headers,
    );
    return { status: res.status, code: (res.body as { code?: string } | null)?.code, calls };
  }

  it("carries on from the app's own window, and only then", async () => {
    expect(await carryOn({})).toMatchObject({ status: 200, calls: ["carry-on"] });
    expect(await carryOn({}, { headers: OTHER_PAGE })).toMatchObject({ status: 403, calls: [] });
    expect(await carryOn({}, { policy: false })).toMatchObject({ status: 403, calls: [] });
  });

  it("takes no folder beside it, and anything but `true` is a plain relaunch", async () => {
    expect(await carryOn({}, { body: { cwd: os.homedir() } })).toMatchObject({
      status: 400,
      calls: [],
    });
    expect(await carryOn({}, { body: { allowAccountSwitch: "true" } })).toMatchObject({
      status: 200,
      calls: ["relaunch"],
    });
  });

  it.each([
    ["no-account-question", LAUNCHER_ERROR_NO_ACCOUNT_QUESTION],
    ["conversation-unavailable", LAUNCHER_ERROR_CONVERSATION_UNAVAILABLE],
  ] as const)("answers %s with its own 409", async (why, code) => {
    expect(await carryOn({ respawnResult: { spawned: false, why } })).toMatchObject({
      status: 409,
      code,
    });
  });

  async function setSkip(value: boolean, headers?: Record<string, string>, fails = false) {
    const patches: LauncherSettingsPatch[] = [];
    const sup = makeFakeSupervisor({
      updateSettings: async (patch) => {
        patches.push(patch);
        if (fails) throw new SettingsNewerError();
        return { ...DEFAULT_LAUNCHER_SETTINGS, ...patch };
      },
    });
    const { app } = makeApp({ ...baseDeps(sup), ownWindow });
    const res = await request(
      app,
      "POST",
      "/api/launcher/settings",
      { nonce: await freshNonce(app), patch: { skipSafetyCheck: value } },
      headers,
    );
    return { status: res.status, code: (res.body as { code?: string }).code, patches };
  }

  it("skips the check only for the app's own window; any allowed page may bring it back", async () => {
    expect(await setSkip(true)).toMatchObject({
      status: 200,
      patches: [{ skipSafetyCheck: true }],
    });
    expect(await setSkip(true, OTHER_PAGE)).toMatchObject({ status: 403, patches: [] });
    expect(await setSkip(false, OTHER_PAGE)).toMatchObject({ status: 200 });
  });

  it("says when the check is back but could not be saved", async () => {
    expect(await setSkip(false, undefined, true)).toMatchObject({
      status: 409,
      code: LAUNCHER_ERROR_OFF_NOT_SAVED,
    });
    expect(await setSkip(true, undefined, true)).toMatchObject({
      status: 409,
      code: "LAUNCHER_SETTINGS_NEWER",
    });
  });
});

describe("what Claude Code itself stopped or limited, on the status (#2339, #2387)", () => {
  it.each([
    [{ running: false, restartPending: true, startRefusal: "config" }, "startRefusal"],
    [
      { ...makeFakeSupervisor({ running: true }).status(), actionsUnchecked: "no-check" },
      "actionsUnchecked",
    ],
  ] as const)("%j reaches loopback and never the LAN", async (status, field) => {
    const sup: Supervisor = { ...makeFakeSupervisor(), status: () => status };
    const loop = await request(makeApp(baseDeps(sup)).app, "GET", "/api/launcher/status");
    expect(loop.body).toHaveProperty(field);
    const lan = makeApp(baseDeps(sup), { remoteAddress: "192.168.1.50" }).app;
    expect((await request(lan, "GET", "/api/launcher/status")).body).not.toHaveProperty(field);
  });
});
