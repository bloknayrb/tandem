import type { Express, NextFunction, Request, Response } from "express";
import express from "express";

import {
  API_ANNOTATION_REPLY,
  API_BACKUPS,
  API_BACKUPS_ACKNOWLEDGE,
  API_BACKUPS_RESTORE,
  API_CHANNEL_AWARENESS,
  API_CHANNEL_ERROR,
  API_CHANNEL_REPLY,
  API_CHAT,
  API_CLOSE,
  API_CONVERT,
  API_DIAGNOSTICS,
  API_DOCUMENT_COMPARE,
  API_DOCUMENT_MAKE_EDITABLE,
  API_DOCUMENT_RAW,
  API_DOCUMENT_RELOAD,
  API_EXTERNAL_CONFLICT_RESOLVE,
  API_INFO,
  API_LICENSE_ACTIVATE,
  API_LICENSE_DEACTIVATE,
  API_LICENSE_STATUS,
  API_MODE,
  API_MODE_RELEASE,
  API_NOTIFY_STREAM,
  API_OPEN,
  API_OWNERSHIP,
  API_OWNERSHIP_OWNERS,
  API_PMD_ASSET,
  API_PMD_COMMENTS,
  API_PMD_FONTS,
  API_PMD_PAGE,
  API_PMD_PAGES,
  API_PMD_PDF,
  API_PMD_RUNS,
  API_PMD_RUNS_PAGE,
  API_PMD_VIEW,
  API_READ_ONLY_FILE_RESOLVE,
  API_REMOVE_ANNOTATION,
  API_RENAME,
  API_REPLAY_TUTORIAL,
  API_ROTATE_TOKEN,
  API_SAVE,
  API_SCRATCHPAD,
  API_SESSIONS,
  API_SESSIONS_CLEAR,
  API_SESSIONS_DELETE,
  API_SHUTDOWN,
  API_STORE_RECLAIM_LOCK,
  API_UPLOAD,
  API_WINDOW_COPY,
} from "../../shared/api-paths.js";
import { TAURI_HOSTNAME, TAURI_LINUX_ORIGIN } from "../../shared/constants.js";
import { ERROR_CODE_BAD_ORIGIN } from "../../shared/integrations/contract.js";
import { isLoopback } from "../auth/middleware.js";
import { licenceOwnWindowGate, ownWindowGate } from "../models/own-window.js";
import { ownershipEnabled } from "../ownership-flag.js";
import { licenseBody, reloadBody, smallBody, uploadBody } from "./body-parsers.js";
import type { Handler } from "./routes/_shared.js";
import { handleAnnotationReply } from "./routes/annotation-reply.js";
import { handleListBackups, handleRestoreBackup } from "./routes/backups.js";
import { handleAcknowledgeKeptEdits } from "./routes/backups-ack.js";
import { handleClose } from "./routes/close.js";
import { handleGetDocumentCompare } from "./routes/compare.js";
import { handleConvert } from "./routes/convert.js";
import { makeDiagnosticsHandler } from "./routes/diagnostics.js";
import { handleGetDocumentRaw } from "./routes/document-raw.js";
import { handleReloadFromMarkdown } from "./routes/document-reload.js";
import { handleResolveExternalConflict } from "./routes/external-conflict.js";
import { makeInfoHandler } from "./routes/info.js";
import {
  type ActivateLicenseDeps,
  makeActivateLicenseHandler,
  makeDeactivateLicenseHandler,
  makeGetLicenseStatusHandler,
} from "./routes/license.js";
import {
  MAKE_EDITABLE_OWN_WINDOW_MESSAGE,
  makeMakeEditableHandler,
} from "./routes/make-editable.js";
import { handleMode } from "./routes/mode.js";
import { handleModeRelease } from "./routes/mode-release.js";
import { handleNotifyStream } from "./routes/notify-stream.js";
import { handleOpen } from "./routes/open.js";
import {
  handleOwnershipControl,
  handleOwnersList,
  ownershipRouteGate,
} from "./routes/ownership.js";
import { makePmdCommentsHandler, PMD_COMMENTS_OWN_WINDOW_MESSAGE } from "./routes/pmd-comments.js";
import { makePmdFontsHandler } from "./routes/pmd-fonts.js";
import { makePmdPageHandler, makePmdPagesHandler } from "./routes/pmd-pages.js";
import { makePmdPdfHandler } from "./routes/pmd-pdf.js";
import { makePmdRunsHandler } from "./routes/pmd-runs.js";
import { makePmdRunsPageHandler } from "./routes/pmd-runs-page.js";
import { handleGetPmdAsset, handleGetPmdView } from "./routes/pmd-view.js";
import { handleResolveReadOnlyFile } from "./routes/read-only-file.js";
import { handleRemoveAnnotation } from "./routes/remove-annotation.js";
import { handleRename } from "./routes/rename.js";
import { handleReplayTutorial } from "./routes/replay-tutorial.js";
import { makeRotateTokenHandler } from "./routes/rotate-token.js";
import { handleSave } from "./routes/save.js";
import { handleScratchpad } from "./routes/scratchpad.js";
import { handleClearSessions, handleDeleteSession, handleListSessions } from "./routes/sessions.js";
import { makeShutdownHandler, type ShutdownRouteDeps } from "./routes/shutdown.js";
import { handleStoreReclaimLock } from "./routes/store-reclaim.js";
import { handleUpload } from "./routes/upload.js";
import { handleWindowCopy, windowCopyBody } from "./routes/window-copy.js";

export { isValidNodeBinary } from "../../shared/integrations/node-binary-name.js";
export type { Handler } from "./routes/_shared.js";
// Re-export shared utilities that tests and other modules import from here
export { errorCodeToHttpStatus } from "./routes/_shared.js";

/**
 * Check if a Host header value is allowed (127.0.0.1 + `[::1]` + tauri.localhost +
 * optional extra hosts).
 *
 * Narrowed in #477 PR 2: the `localhost` hostname is no longer accepted on its own.
 * Tauri sends `Host: tauri.localhost`; the sidecar health checks use `127.0.0.1`.
 * Exported for testing.
 *
 * `[::1]` is admitted because ADR-056 accepts `TANDEM_BIND_HOST=::1`, and on that
 * bind `[::1]` is the only address the server answers on — the published
 * `wakeUrl` names it. Why that is safe: this check exists to stop DNS rebinding,
 * which needs the browser to send a Host naming a DOMAIN the attacker controls.
 * An IP literal cannot be rebound, so `[::1]` is exactly as safe as `127.0.0.1`,
 * already admitted. Only the canonical form is accepted; `[0:0:0:0:0:0:0:1]`,
 * zone ids and IPv4-mapped literals fail closed (browsers normalise to `[::1]`).
 * The Origin allowlist (`isLocalhostOrigin`) is deliberately NOT widened with it.
 *
 * @param host - The Host header value (may include port).
 * @param extraHosts - Additional hosts to allow (e.g. a LAN IP when
 *   TANDEM_BIND_HOST is non-loopback). Always empty for loopback binds.
 */
export function isHostAllowed(host: string | undefined, extraHosts: string[] = []): boolean {
  const raw = host ?? "";
  if (raw.startsWith("[")) {
    // Malformed (anything but `[addr]` or `[addr]:digits`) is refused here,
    // never handed on as a parsed sentinel.
    const inner = /^\[([^\]]*)\](?::\d+)?$/.exec(raw)?.[1];
    if (inner === undefined) return false;
    // Only an IPv6 extra host (stored bare, `fe80::1`) may match a bracketed
    // literal, so `[192.168.1.50]` never matches an IPv4 entry.
    return inner === "::1" || (inner.includes(":") && extraHosts.includes(inner));
  }
  const reqHost = raw.split(":")[0];
  if (reqHost === "127.0.0.1" || reqHost === TAURI_HOSTNAME) {
    return true;
  }
  return extraHosts.includes(reqHost);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Check if an Origin header is an allowed local URL. Exported for testing.
 *
 * Narrowed in #477 PR 2: of the *hostname* forms only `127.0.0.1` and
 * `tauri.localhost` are accepted; the bare `localhost` hostname is rejected to
 * align with the browser-distribution deprecation and remove a DNS-resolution
 * attack surface.
 *
 * This regex is not the whole allowlist — `isLocalhostOrigin` below also accepts
 * `TAURI_LINUX_ORIGIN` (`tauri://localhost`) via a separate exact-string branch.
 * Saying "only 127.0.0.1 and tauri.localhost are accepted" here read as a claim
 * about the accepted set and stopped being true when that branch was added
 * (#1307).
 */
export const LOCALHOST_ORIGIN_RE = new RegExp(
  `^https?://(127\\.0\\.0\\.1|${escapeRegExp(TAURI_HOSTNAME)})(:\\d+)?$`,
);
export function isLocalhostOrigin(origin: string | undefined): boolean {
  // The Linux Tauri WebView origin is the custom scheme `tauri://localhost`
  // (Windows uses `http://tauri.localhost`, matched by the regex above). It is
  // unforgeable by remote content, so an exact-string match is the precise
  // Linux analog — never a `tauri://*` wildcard.
  return origin === TAURI_LINUX_ORIGIN || LOCALHOST_ORIGIN_RE.test(origin ?? "");
}

/**
 * Create a CORS + DNS rebinding protection middleware for /api/* routes.
 *
 * @param extraHosts - Additional hosts to allow beyond localhost/127.0.0.1/tauri.localhost.
 *   Pass the resolved LAN IP when TANDEM_BIND_HOST is non-loopback so that
 *   browsers on the LAN (which send e.g. `Host: 192.168.1.50:3479`) are not
 *   blocked by the DNS-rebinding check.
 */
export function createApiMiddleware(extraHosts: string[] = []): Handler {
  return function apiMiddlewareFn(req: Request, res: Response, next: NextFunction): void {
    if (!isHostAllowed(req.headers.host as string | undefined, extraHosts)) {
      res.status(403).json({ error: "FORBIDDEN", message: "Host not allowed." });
      return;
    }
    const origin = req.headers.origin as string | undefined;
    // Emit the header ONLY for an allowlisted origin. Absence is the denial.
    //
    // This was previously `... : "null"`, which reads as a deny value and is
    // not one: `null` is the origin serialization the Fetch spec assigns to
    // OPAQUE contexts, so a sandboxed/`data:`/`srcdoc` iframe on any page sends
    // `Origin: null`, the CORS check byte-matches it, and the response body
    // becomes cross-origin readable. Absence has no matching semantics at all,
    // so it denies every origin including opaque ones (#1291).
    //
    // The two surfaces that would otherwise catch this both legitimately pass:
    // the attacker fetches `127.0.0.1` directly so the Host check is satisfied,
    // and the victim's browser is on loopback so auth is exempt. CORS is the
    // only control in play, which is why getting it exactly right matters here.
    //
    // Reaches further than the /api JSON routes: the SSE handlers set their
    // headers with `res.writeHead(200, {...})`, which Node MERGES with headers
    // already set here rather than replacing them — so `/api/events` inherited
    // this too and was `EventSource`-readable cross-origin. If either stream is
    // ever rewritten to a replacing header write, that coverage disappears
    // silently.
    if (isLocalhostOrigin(origin)) {
      res.header("Access-Control-Allow-Origin", origin!);
    }
    // The response genuinely varies by Origin and /api carries no Cache-Control,
    // so it is heuristically cacheable. Set unconditionally, including on the
    // denied responses.
    res.header("Vary", "Origin");
    // DELETE added in #477 PR 3c-i for /api/integrations/secrets/:ref — Tauri's
    // tauri.localhost origin sends preflight for cross-origin requests, and
    // omitting DELETE here silently breaks secret deletion.
    res.header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.header(
      "Access-Control-Allow-Headers",
      typeof req.path === "string" && req.path.startsWith("/api/acp/")
        ? "Content-Type, X-Tandem-Desktop-Acp-Token"
        : "Content-Type",
    );
    if (req.method === "OPTIONS") {
      res.sendStatus(204);
      return;
    }
    next();
  };
}

/** Default CORS + DNS rebinding protection middleware (loopback-only allowlist). */
export const apiMiddleware: Handler = createApiMiddleware();

/**
 * The only `/api` paths a non-loopback caller may reach with a non-GET method.
 *
 * The channel shim (`src/channel/`) and the plugin monitor (`src/monitor/`) are
 * documented to run against a non-loopback `TANDEM_URL` — that is how Cowork
 * reaches a Tandem running elsewhere — so gating them would break that
 * transport, not harden it. While ADR-056's `LAN_BIND_ENABLED` is false the
 * server listens on loopback only, so this carve-out is unreachable from
 * another machine; it stays for the re-enable.
 *
 * The whole `/api/channel-*` family is carved out. Its three remaining members
 * (`channel-awareness`, `channel-error`, `channel-reply`) all have a
 * non-loopback caller in the shim or the monitor. One member of the set,
 * `DELETE /api/chat`, whose only caller builds a hardcoded `127.0.0.1` URL, has
 * no non-loopback caller right now, but picking it off would be an untested
 * tightening of a documented transport. The two permission-relay POSTs were
 * members until #1885 deleted their routes; they left the set with them, and
 * `tests/server/api-loopback-invariant.test.ts` pins that a LAN POST to either
 * path is refused. Widening this set is the one hand-maintained decision left
 * in the invariant; treat an addition as a security change.
 *
 * **Keyed by METHOD AND PATH, not path alone.** Every doc and comment describes
 * the exemption as `DELETE /api/chat`, and a path-only set would not mean that —
 * it would exempt `POST /api/chat` too. That route does not exist today, but it
 * is the obvious next one on this path, and it would inherit LAN-write access
 * with nothing in the diff or the tests able to notice. For four paths, forgetting
 * would have failed OPEN — the precise failure this middleware exists to end.
 *
 * NOT here:
 * - `/api/shutdown` IS covered by the invariant like every other mutator. It
 *   additionally gates itself, more strictly (its Origin half must permit an
 *   ABSENT Origin, which `assertOriginAllowlisted` rejects). Covered twice, not
 *   exempt — do not read its hand-rolled gate as redundant.
 * - `/api/wake` is a WebSocket upgrade registered on the `http.Server` upgrade
 *   event (`events/wake-socket.ts`), so `app.use("/api", …)` structurally never
 *   sees it. It carries its own Origin guard. It is an exception to the reach of
 *   this middleware, not to the policy.
 */
const NON_LOOPBACK_ALLOWED: ReadonlySet<string> = new Set(
  (
    [
      ["POST", API_CHANNEL_AWARENESS],
      ["POST", API_CHANNEL_ERROR],
      ["POST", API_CHANNEL_REPLY],
      ["DELETE", API_CHAT],
    ] as const
  ).map(([method, path]) => `${method} ${normalizeApiPath(path)}`),
);

/**
 * Normalize a request path for carve-out lookup.
 *
 * Express 5 routes case-insensitively and non-strictly, so `/api/Channel-Reply`
 * and `/api/channel-reply/` both reach the handler — but arrive here as
 * different strings. An exact-set miss fails CLOSED (403 on a route that would
 * otherwise work), so neither is an evasion vector; both are ways Cowork breaks
 * for a caller that did nothing wrong. Normalizing is about not breaking them.
 */
function normalizeApiPath(path: string): string {
  const lowered = path.toLowerCase();
  const collapsed = `/${lowered.replace(/^\/+/, "")}`;
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : collapsed;
}

/**
 * `/api` is loopback-only for every method except GET/HEAD/OPTIONS (#1320).
 *
 * This inverts what used to be the shape of the rule. Every other gate on this
 * surface is a call inside a handler body, which means a new route inherits
 * nothing and the gate is invisible at the registration site — that is how nine
 * mutating routes ended up ungated by omission rather than decision, and how the
 * contested count went 4 → 11 → 9 → 10 across three review passes. Here the
 * default is deny and the EXEMPTIONS are the enumerated thing, so forgetting to
 * touch this file fails closed.
 *
 * **Non-GET, not "mutating".** The distinction is load-bearing: whether a
 * handler mutates is a property of its body, not knowable at the mount, so a
 * rule phrased over mutation would require the same per-route inventory this
 * exists to abolish. (The example that used to illustrate it,
 * `GET /api/channel-permission` evicting expired entries, was deleted with the
 * relay in #1885; the reason does not depend on it.) Reads keep their existing
 * per-route posture — `document/raw` and `diagnostics` 403 by hand, while `info`, `sessions`, `backups`,
 * `launcher/status`, `models` and `integrations` scrub their payload for a
 * non-loopback caller instead of refusing. That scrubbing is what the LAN Host
 * accommodation (`createApiMiddleware`'s `extraHosts`) is for, and widening this
 * middleware to GET would strand it.
 *
 * Peer address only, never the `Host` header — that is what makes DNS rebinding
 * non-exploitable here, and it is the property most easily "simplified" away.
 */
export function enforceLoopbackMutation(req: Request, res: Response, next: NextFunction): void {
  const method = req.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    next();
    return;
  }
  // `req.path` is MOUNT-RELATIVE under `app.use("/api", …)` — it reads
  // `/channel-reply`, not `/api/channel-reply`. Matching the `/api`-prefixed
  // API_* constants against it misses every carve-out and 403s all of Cowork.
  // `req.originalUrl` is not the fix either: it carries the query string.
  // `req.baseUrl` preserves the request's casing (`/API/open` yields `/API`),
  // which is why the join is normalized rather than compared raw.
  const fullPath = normalizeApiPath(`${req.baseUrl}${req.path}`);
  if (NON_LOOPBACK_ALLOWED.has(`${method} ${fullPath}`)) {
    next();
    return;
  }
  if (isLoopback(req.socket.remoteAddress)) {
    next();
    return;
  }
  // `createApiMiddleware` is threaded PER ROUTE as each registrar's `mw`
  // argument, so it runs after this path-wide mount and never gets to set CORS
  // headers on a rejection. Narrow population: everyone reaching this line is
  // non-loopback, so a LAN browser sending `Origin: http://192.168.x.x` is not
  // allowlisted and still sees an opaque CORS failure. This fires only for a
  // page served from another machine's own `127.0.0.1`, or a remote Tauri shell
  // — kept because emitting nothing would be a second bug layered on the first.
  if (isLocalhostOrigin(req.headers.origin as string | undefined)) {
    res.header("Access-Control-Allow-Origin", req.headers.origin as string);
  }
  res.header("Vary", "Origin");
  res.status(403).json({
    error: "FORBIDDEN",
    code: ERROR_CODE_BAD_ORIGIN,
    message:
      "/api is loopback-only for this method: it must be called from the computer running Tandem. Holding an auth token is not sufficient.",
  });
}

/**
 * Register /api/* routes on the Express app.
 *
 * @param mw - The DNS-rebinding middleware to use. Pass `createApiMiddleware([lanIP])`
 *   when TANDEM_BIND_HOST is non-loopback so LAN Host headers are allowed.
 *   Defaults to the standard loopback-only `apiMiddleware`.
 * @param setCurrentToken - Required callback invoked by `POST /api/rotate-token` to
 *   update the in-memory current-token slot in the auth middleware after rotation.
 * @param getCurrentToken - Required callback that returns the current in-memory token
 *   before rotation; used to register the grace-window slot from a trusted source
 *   rather than from the request body.
 * @param infoHandlerDeps - Dependencies for GET /api/info (version, toolCount, etc.).
 * @param diagnosticsHandlerDeps - Dependencies for GET /api/diagnostics (live ports,
 *   version, transport).
 * @param shutdownDeps - Graceful-shutdown wiring for POST /api/shutdown (#1088).
 *   Provided by the entry point in HTTP mode; when omitted (tests), the route
 *   is not registered and callers get a 404.
 */
/**
 * Reject an implausibly large body on the license-activate route before any
 * parser buffers it. A signed license is ~650 bytes; 64 KB is a generous
 * ceiling that still refuses anything that isn't a license.
 *
 * Checks the declared `Content-Length` only — `licenseBody`, the 64 KB parser right
 * after it, is the backstop for a missing/lying header. This is defense in depth, not the primary gate: the
 * route is loopback-restricted, origin-checked when an Origin is present,
 * inside the handler (#2205).
 */
export function rejectOversizeLicenseBody(req: Request, res: Response, next: NextFunction): void {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > 64 * 1024) {
    res.status(413).json({
      error: "PAYLOAD_TOO_LARGE",
      message: "That's far too long to be a license key.",
    });
    return;
  }
  next();
}

export const SCRATCHPAD_JSON_LIMIT_BYTES = 1024 * 1024;
const parseScratchpadJson = express.json({ limit: "1mb" });

/** A route-local parser so seeded exports never pass through the 70 MiB upload parser. */
export function scratchpadJsonBody(req: Request, res: Response, next: NextFunction): void {
  parseScratchpadJson(req, res, (err?: unknown) => {
    if (!err) {
      next();
      return;
    }
    const status = (err as { status?: number }).status === 413 ? 413 : 400;
    res.status(status).json({
      error: status === 413 ? "PAYLOAD_TOO_LARGE" : "BAD_REQUEST",
      message:
        status === 413
          ? "Scratchpad content must be no larger than 1 MiB."
          : "Scratchpad content must be valid JSON.",
    });
  });
}

export function registerApiRoutes(
  app: Express,
  // Formerly threaded into the (now-removed) /api/setup handler; auth-token
  // wiring for rotate-token flows through setCurrentToken/getCurrentToken.
  // Kept positionally so the caller signature is unchanged (#477 PR 3c-ii-c).
  _token: string | undefined,
  mw: Handler,
  setCurrentToken: (t: string) => void,
  getCurrentToken: () => string | null,
  infoHandlerDeps: Parameters<typeof makeInfoHandler>[0],
  diagnosticsHandlerDeps: Parameters<typeof makeDiagnosticsHandler>[0],
  shutdownDeps?: ShutdownRouteDeps,
  /**
   * Launcher resume on activation (#1521) and the own-window policy the licence
   * routes use (#2707). Omitted in tests → no resume, and any request carrying
   * an `Origin` is refused or scrubbed.
   */
  licenseDeps?: ActivateLicenseDeps,
): void {
  // Every POST below names its one body parser, after `mw` (`body-parsers.ts`).
  // App metadata endpoint — consumed by the client's About panel
  app.get(API_INFO, mw, makeInfoHandler(infoHandlerDeps));

  // Embedded doctor report for the About panel's "Copy diagnostics" button.
  // The handler additionally gates on loopback (the report embeds local paths).
  app.get(API_DIAGNOSTICS, mw, makeDiagnosticsHandler(diagnosticsHandlerDeps));

  // SSE notification stream for browser toasts
  app.get(API_NOTIFY_STREAM, mw, handleNotifyStream);

  // NOTE: /api/mode is GET-only — no OPTIONS registration
  app.get(API_MODE, mw, handleMode);

  // WS-A2 Solo→Tandem release. Gated on origin allowlist + loopback inside the
  // handler (mutates mode + annotation markers).
  app.options(API_MODE_RELEASE, mw);
  app.post(API_MODE_RELEASE, mw, smallBody, handleModeRelease);

  // License status (#1116). GET-only; Tandem's own callers (its own window, or
  // no Origin: the updater, the CLI, doctor) get the full state (licensee email
  // + licenseId); everyone else, including a page on another local port, gets a
  // PII-scrubbed subset (#1199 dry run).
  app.get(API_LICENSE_STATUS, mw, makeGetLicenseStatusHandler(licenseDeps));

  // License activate (#1116). `licenceOwnWindowGate` (#2707) answers before the
  // body is read; the handler decides again, after the origin allowlist (when an
  // Origin is present) and loopback. Both decisions stay (docs/security.md): only Tandem's own window or an Origin-less
  // caller (the `tandem activate` CLI, #2205) may install a licence.
  //
  // `rejectOversizeLicenseBody` runs BEFORE the body parser, because a license
  // blob is under 2 KB.
  //
  // It is defense in depth ONLY: it reads the caller's own `Content-Length`, so
  // omitting that header (or using chunked transfer encoding) skips it
  // entirely. The bound that actually holds is inside `activateLicense`, which
  // rejects over `MAX_NORMALIZE_INPUT` before allocating anything.
  app.options(API_LICENSE_ACTIVATE, mw);
  app.post(
    API_LICENSE_ACTIVATE,
    mw,
    licenceOwnWindowGate(licenseDeps?.ownWindow, "activated"),
    rejectOversizeLicenseBody,
    licenseBody,
    makeActivateLicenseHandler(licenseDeps),
  );

  // License deactivate (#1943): local delete of the licence file and grace
  // record. Same gates as activate, plus a required `{ confirm: true }` JSON
  // body as the preflight proof for the Origin-less CLI.
  app.options(API_LICENSE_DEACTIVATE, mw);
  app.post(
    API_LICENSE_DEACTIVATE,
    mw,
    licenceOwnWindowGate(licenseDeps?.ownWindow, "removed"),
    smallBody,
    makeDeactivateLicenseHandler(licenseDeps),
  );

  app.options(API_OPEN, mw);
  app.post(API_OPEN, mw, smallBody, handleOpen);

  app.options(API_CLOSE, mw);
  app.post(API_CLOSE, mw, smallBody, handleClose);

  app.options(API_SAVE, mw);
  app.post(API_SAVE, mw, smallBody, handleSave);

  // Rename is gated on origin allowlist + loopback inside the handler (#1121 F6).
  app.options(API_RENAME, mw);
  app.post(API_RENAME, mw, smallBody, handleRename);

  app.options(API_UPLOAD, mw);
  app.post(API_UPLOAD, mw, uploadBody, handleUpload);

  app.options(API_SCRATCHPAD, mw);
  app.post(API_SCRATCHPAD, mw, scratchpadJsonBody, handleScratchpad);

  app.options(API_CONVERT, mw);
  app.post(API_CONVERT, mw, smallBody, handleConvert);

  // Raw-markdown source view/edit (#1021). GET is loopback-only (full doc
  // content must not be disclosed to LAN peers, #1121 F5); POST is gated on
  // origin allowlist + loopback inside the handler (#1121 F6).
  app.get(API_DOCUMENT_RAW, mw, handleGetDocumentRaw);
  // The compare view (ADR-057 PR 4): loopback-only by hand, like raw above.
  app.get(API_DOCUMENT_COMPARE, mw, handleGetDocumentCompare);
  // A .pmd's style breaks and form values for the editor: loopback-only by hand.
  app.get(API_PMD_VIEW, mw, handleGetPmdView);
  // One of its checked image assets, by the version the view named: loopback-only by hand.
  app.get(API_PMD_ASSET, mw, handleGetPmdAsset);
  // Its real pages, laid out by the layout engine: loopback and own window only, in the handler.
  app.get(API_PMD_PAGES, mw, makePmdPagesHandler(licenseDeps?.ownWindow));
  app.get(API_PMD_PAGE, mw, makePmdPageHandler(licenseDeps?.ownWindow));
  app.get(API_PMD_FONTS, mw, makePmdFontsHandler(licenseDeps?.ownWindow));
  app.get(API_PMD_RUNS, mw, makePmdRunsHandler(licenseDeps?.ownWindow));
  app.get(API_PMD_RUNS_PAGE, mw, makePmdRunsPageHandler(licenseDeps?.ownWindow));
  // The same document as a checked PDF, for export: loopback and own window only, in the handler.
  app.get(API_PMD_PDF, mw, makePmdPdfHandler(licenseDeps?.ownWindow));
  app.options(API_PMD_COMMENTS, mw);
  app.post(
    API_PMD_COMMENTS,
    mw,
    ownWindowGate(licenseDeps?.ownWindow, PMD_COMMENTS_OWN_WINDOW_MESSAGE),
    smallBody,
    makePmdCommentsHandler(licenseDeps?.ownWindow),
  );
  app.options(API_DOCUMENT_RELOAD, mw);
  app.post(API_DOCUMENT_RELOAD, mw, reloadBody, handleReloadFromMarkdown);
  // What a window still held when the server restarted (#2837). Same gates, in the handler.
  app.options(API_WINDOW_COPY, mw);
  app.post(API_WINDOW_COPY, mw, windowCopyBody, handleWindowCopy);

  // Pre-overwrite document backups (#1086). GET strips absolute filePath to
  // basename for non-loopback callers (#1121 F5); POST is gated on origin
  // allowlist + loopback inside the handler (#1121 F6).
  app.get(API_BACKUPS, mw, handleListBackups);
  app.options(API_BACKUPS_RESTORE, mw);
  app.post(API_BACKUPS_RESTORE, mw, smallBody, handleRestoreBackup);
  // The kept-edits banner's Dismiss (ADR-057 PR 2). Same gates, in the handler.
  app.options(API_BACKUPS_ACKNOWLEDGE, mw);
  app.post(API_BACKUPS_ACKNOWLEDGE, mw, smallBody, handleAcknowledgeKeptEdits);
  // Settings > Replay tutorial (#2605). Reads nothing from its body. Same
  // gates as restore, in the handler.
  app.options(API_REPLAY_TUTORIAL, mw);
  app.post(API_REPLAY_TUTORIAL, mw, smallBody, handleReplayTutorial);

  // External-conflict resolution (#1069, all formats since #1238). Gated on
  // origin allowlist + loopback inside the handler (#1121 F6).
  app.options(API_EXTERNAL_CONFLICT_RESOLVE, mw);
  app.post(API_EXTERNAL_CONFLICT_RESOLVE, mw, smallBody, handleResolveExternalConflict);

  // Read-only-file prompt (#2273). Gated on origin allowlist + loopback inside
  // the handler, like external-conflict above.
  app.options(API_READ_ONLY_FILE_RESOLVE, mw);
  app.post(API_READ_ONLY_FILE_RESOLVE, mw, smallBody, handleResolveReadOnlyFile);
  // "Make editable" (#1590). Own window + loopback, inside the handler.
  app.options(API_DOCUMENT_MAKE_EDITABLE, mw);
  app.post(
    API_DOCUMENT_MAKE_EDITABLE,
    mw,
    ownWindowGate(licenseDeps?.ownWindow, MAKE_EDITABLE_OWN_WINDOW_MESSAGE),
    smallBody,
    makeMakeEditableHandler(licenseDeps?.ownWindow),
  );

  // Annotation reply: browser user posts a reply to an annotation thread.
  app.options(API_ANNOTATION_REPLY, mw);
  app.post(API_ANNOTATION_REPLY, mw, smallBody, handleAnnotationReply);

  app.options(API_REMOVE_ANNOTATION, mw);
  app.post(API_REMOVE_ANNOTATION, mw, smallBody, handleRemoveAnnotation);

  // Document ownership's controls (#2358 PR 5a, ADR-054; ownership design
  // §10.1). Dark: registered only while ownership is on, because a registered
  // path answers OPTIONS with its `Allow` list even when every handler skips
  // it; `ownershipRouteGate` also skips the route per request, for a flag read
  // that changes after registration (tests). Flag off each path answers as an
  // unknown route does. The POST gates on origin allowlist + loopback inside
  // the handler and requires a parsed JSON body; the GET checks the peer
  // address itself.
  if (ownershipEnabled()) {
    app.options(API_OWNERSHIP, ownershipRouteGate, mw);
    app.post(API_OWNERSHIP, ownershipRouteGate, mw, smallBody, handleOwnershipControl);
    app.get(API_OWNERSHIP_OWNERS, ownershipRouteGate, mw, handleOwnersList);
  }

  // Stale store.lock reclaim (#1077). Mutating: the handler gates on origin
  // allowlist + loopback before touching the lockfile (same posture as the
  // session-management mutations).
  app.options(API_STORE_RECLAIM_LOCK, mw);
  app.post(API_STORE_RECLAIM_LOCK, mw, smallBody, handleStoreReclaimLock);

  // Persisted-session management UI (#103): list (strips filePath to basename for
  // non-loopback callers, #1121 F5); mutating routes gate on origin + loopback.
  app.get(API_SESSIONS, mw, handleListSessions);

  app.options(API_SESSIONS_DELETE, mw);
  app.post(API_SESSIONS_DELETE, mw, smallBody, handleDeleteSession);

  app.options(API_SESSIONS_CLEAR, mw);
  app.post(API_SESSIONS_CLEAR, mw, smallBody, handleClearSessions);

  // Token rotation: CLI calls this to activate the 60-second grace window and swap the
  // in-memory current token to the NEW token that was already written to disk.
  // Auth is handled by app.use("/api", authMiddleware) — request must carry Bearer <OLD token>.
  // previousToken is NOT accepted from the request body — the handler captures it from
  // getCurrentToken() to prevent callers from injecting arbitrary strings into the grace slot.
  app.options(API_ROTATE_TOKEN, mw);
  app.post(
    API_ROTATE_TOKEN,
    mw,
    smallBody,
    makeRotateTokenHandler({ setCurrentToken, getCurrentToken }),
  );

  // Graceful shutdown (#1088): the Tauri shell POSTs here before falling back
  // to a hard kill, so the Node shutdown sequence (dirty-doc flush + session
  // save) runs on restart/update. No body parser — the route takes no request
  // body. Gating (unconditional loopback + Origin allowlist when present)
  // lives inside the handler.
  if (shutdownDeps) {
    app.options(API_SHUTDOWN, mw);
    app.post(API_SHUTDOWN, mw, smallBody, makeShutdownHandler(shutdownDeps));
  }
}
