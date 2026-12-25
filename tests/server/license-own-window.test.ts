/**
 * The licence routes answer the licensee's email and the licence id, and accept
 * an activate or deactivate, only from Tandem's own window or a caller with no
 * `Origin` (the desktop updater, the CLI, doctor). The shared CORS allowlist
 * reflects `127.0.0.1` on ANY port, so without this a page served from another
 * local port could read the email (and, once the gate is on, the licence id)
 * and remove or replace the licence. Found by the #1199 dry run, 2026-12-09.
 */
import type { Request, Response } from "express";
import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as licenseState from "../../src/server/license/license-state.js";
import type { LicenseState } from "../../src/server/license/license-types.js";
import {
  handleGetLicenseStatus,
  makeDeactivateLicenseHandler,
  makeGetLicenseStatusHandler,
} from "../../src/server/mcp/routes/license.js";
import {
  createOwnWindowPolicy,
  licenceOwnWindowGate,
  mayUseLicenceRoutes,
} from "../../src/server/models/own-window.js";
import { TAURI_HOSTNAME, TAURI_LINUX_ORIGIN } from "../../src/shared/constants.js";
import { teardownFileAppDataDir } from "../helpers/app-data-teardown.js";

const PORT = 3479;
const PAGE = `http://127.0.0.1:${PORT}`;
const WEBVIEW_WIN = `http://${TAURI_HOSTNAME}`;

/** A desktop sidecar bound at 127.0.0.1:3479, with the E2E-style allowance. */
const OWN = createOwnWindowPolicy({
  getBound: () => ({ address: "127.0.0.1", port: PORT }),
  allowance: "http://127.0.0.1:5199",
  desktop: true,
});

const LICENSED: LicenseState = {
  gateActive: true,
  status: "licensed",
  updateWindowCurrent: true,
  license: {
    id: "lic-123",
    email: "jane@example.com",
    type: "personal",
    createdAt: new Date(0).toISOString(),
    expiresAt: null,
    version: "1.0",
    keyId: "0123456789abcdef",
  },
  licenseId: "lic-123",
};

function req(
  headers: Record<string, string>,
  body?: unknown,
  remoteAddress = "127.0.0.1",
): Request {
  return { headers, socket: { remoteAddress }, body } as unknown as Request;
}

function fakeRes(): Response & { body: unknown; statusCode: number } {
  const r = {
    body: undefined as unknown,
    statusCode: 200,
    status(code: number) {
      r.statusCode = code;
      return r;
    },
    json(b: unknown) {
      r.body = b;
      return r;
    },
  };
  return r as unknown as Response & { body: unknown; statusCode: number };
}

const FULL_CALLERS: [string, Record<string, string>][] = [
  ["no Origin and no Sec-Fetch-Site (the updater, the CLI, doctor)", {}],
  ["the npm page's same-origin GET", { "sec-fetch-site": "same-origin" }],
  ["a user-typed navigation", { "sec-fetch-site": "none" }],
  ["the page this server serves", { origin: PAGE }],
  ["the desktop WebView (Windows)", { origin: WEBVIEW_WIN }],
  ["the desktop WebView (macOS, Linux)", { origin: TAURI_LINUX_ORIGIN }],
  ["the development allowance", { origin: "http://127.0.0.1:5199" }],
];

const SCRUBBED_CALLERS: [string, Record<string, string>][] = [
  ["a page on another local port", { origin: "http://127.0.0.1:5173" }],
  ["a page on localhost", { origin: "http://localhost:3479" }],
  ["an opaque origin", { origin: "null" }],
  ["an empty Origin", { origin: "" }],
  ["a cross-site request with no Origin", { "sec-fetch-site": "cross-site" }],
  ["a same-site request with no Origin", { "sec-fetch-site": "same-site" }],
];

describe("mayUseLicenceRoutes", () => {
  it.each(FULL_CALLERS)("admits %s", (_name, headers) => {
    expect(mayUseLicenceRoutes(OWN, req(headers))).toBe(true);
  });

  it.each(SCRUBBED_CALLERS)("refuses %s", (_name, headers) => {
    expect(mayUseLicenceRoutes(OWN, req(headers))).toBe(false);
  });

  it("refuses every Origin when no policy is wired, and still admits a caller with none", () => {
    expect(mayUseLicenceRoutes(undefined, req({ origin: PAGE }))).toBe(false);
    expect(mayUseLicenceRoutes(undefined, req({}))).toBe(true);
  });

  it("does not take the WebView origins as own on a server that is not the desktop sidecar", () => {
    const npm = createOwnWindowPolicy({
      getBound: () => ({ address: "127.0.0.1", port: PORT }),
      desktop: false,
    });
    expect(mayUseLicenceRoutes(npm, req({ origin: WEBVIEW_WIN }))).toBe(false);
  });
});

describe("GET /api/license/status answers the email and licence id only to Tandem's own", () => {
  beforeEach(() => {
    vi.spyOn(licenseState, "resolveLiveLicenseState").mockReturnValue(LICENSED);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const handler = makeGetLicenseStatusHandler({ ownWindow: OWN });

  it.each(FULL_CALLERS)("gives %s the full state", (_name, headers) => {
    const res = fakeRes();
    handler(req(headers), res);
    expect(res.body).toMatchObject({
      licenseId: "lic-123",
      license: { email: "jane@example.com" },
    });
  });

  it.each(SCRUBBED_CALLERS)("gives %s the scrubbed state", (_name, headers) => {
    const res = fakeRes();
    handler(req(headers), res);
    expect(JSON.stringify(res.body)).not.toContain("jane@example.com");
    expect(res.body).not.toHaveProperty("licenseId");
    expect(res.body).not.toHaveProperty("license");
    expect(res.body).not.toHaveProperty("cliActivateEffective");
    expect(res.body).toMatchObject({ gateActive: true, status: "licensed" });
  });

  it("the default handler (no policy) scrubs any Origin-bearing request", () => {
    const res = fakeRes();
    handleGetLicenseStatus(req({ origin: PAGE }), res);
    expect(res.body).not.toHaveProperty("licenseId");
  });

  it("a non-loopback caller is scrubbed even from an own origin", () => {
    const res = fakeRes();
    handler(req({ origin: PAGE }, undefined, "203.0.113.5"), res);
    expect(res.body).not.toHaveProperty("licenseId");
  });
});

describe("a dark build's email is held back the same way", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-licence-own-window-"));
    process.env.TANDEM_APP_DATA_DIR = dir;
    vi.spyOn(licenseState, "resolveLiveLicenseState").mockReturnValue({ gateActive: false });
    vi.spyOn(licenseState, "resolveLicenseState").mockReturnValue(LICENSED);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await teardownFileAppDataDir();
  });

  const handler = makeGetLicenseStatusHandler({ ownWindow: OWN });

  it("own window: the email, so an activation is visibly confirmed", () => {
    const res = fakeRes();
    handler(req({ origin: WEBVIEW_WIN }), res);
    expect(res.body).toMatchObject({ licenseInstalled: true, licenseeEmail: "jane@example.com" });
  });

  it("another local port: installed or not, but no email", () => {
    const res = fakeRes();
    handler(req({ origin: "http://127.0.0.1:5173" }), res);
    expect(res.body).toMatchObject({ licenseInstalled: true });
    expect(res.body).not.toHaveProperty("licenseeEmail");
  });
});

describe("POST /api/license/deactivate from a page on another local port", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-licence-own-window-"));
    process.env.TANDEM_APP_DATA_DIR = dir;
    fs.writeFileSync(path.join(dir, "license.json"), JSON.stringify({ version: 1, blob: "b" }));
  });
  afterEach(async () => {
    await teardownFileAppDataDir();
  });

  it("is refused with 403 and removes nothing", async () => {
    const res = fakeRes();
    await makeDeactivateLicenseHandler({ ownWindow: OWN })(
      req({ origin: "http://127.0.0.1:5173" }, { confirm: true }),
      res,
    );
    expect(res.statusCode).toBe(403);
    expect(fs.existsSync(path.join(dir, "license.json"))).toBe(true);
  });

  it("from the own window, it removes the licence", async () => {
    const res = fakeRes();
    await makeDeactivateLicenseHandler({ ownWindow: OWN })(
      req({ origin: WEBVIEW_WIN }, { confirm: true }),
      res,
    );
    expect(res.statusCode).toBe(200);
    expect(fs.existsSync(path.join(dir, "license.json"))).toBe(false);
  });
});

describe("the licence gate ahead of the parser answers before any body is read", () => {
  const run = (headers: Record<string, string>, verb: "activated" | "removed") => {
    const res = fakeRes();
    const next = vi.fn();
    licenceOwnWindowGate(OWN, verb)(req(headers), res, next);
    return { res, next };
  };

  it.each(SCRUBBED_CALLERS)("refuses %s, naming the route's own verb", (_n, headers) => {
    const act = run(headers, "activated");
    expect(act.next).not.toHaveBeenCalled();
    expect(act.res.statusCode).toBe(403);
    expect(act.res.body).toMatchObject({ code: "OWN_WINDOW_ONLY" });
    expect(JSON.stringify(act.res.body)).toMatch(/activated/);
    const rm = run(headers, "removed");
    expect(rm.next).not.toHaveBeenCalled();
    expect(JSON.stringify(rm.res.body)).toMatch(/removed/);
  });

  it.each(FULL_CALLERS)("passes %s on", (_n, headers) => {
    const { res, next } = run(headers, "activated");
    expect(next).toHaveBeenCalledOnce();
    expect(res.body).toBeUndefined();
  });
});
