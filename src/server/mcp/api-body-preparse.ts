/**
 * Route-sized `/api` body parsing, ahead of the SDK sub-app (#1981).
 *
 * **Why this exists.** `createMcpExpressApp` installs an `express.json()` at
 * body-parser's 100 kB default inside the SDK sub-app, and server.ts mounts
 * that sub-app at the ROOT, above every `/api` registrar. body-parser skips a
 * request whose stream has already been read, so whichever parser runs first
 * owns the body. Before this module the SDK's parser was first for every
 * `/api` body: the registrations' `largeBody` (70 MB) never ran, browser
 * upload failed over ~100 kB, the scratchpad's own 1 MiB parser was capped at
 * 100 kB, and `rejectOversizeLicenseBody` ran after the parse it was meant to
 * precede.
 *
 * **What it is.** A router mounted directly above the SDK sub-app mount, after
 * `authMiddleware`, `enforceLoopbackMutation` and the `/health` / well-known
 * GETs. It is NOT a registrar: it never answers a success. The only responses
 * it produces are a Host or Origin gate's 403, the own-window 403s below, a parse error
 * (forwarded to the outer `bodyErrorHandler`), or the scratchpad / licence
 * 413s, which are existing route code reused. Each route chain ends in a
 * parser, which calls `next()`, so routing continues into the SDK sub-app and
 * then the real registration.
 * On those later passes the SDK's `express.json()` and the registration's own
 * parser see a finished stream and skip it. The `largeBody` argument the
 * registrars still take is therefore a backstop: while this router is mounted,
 * the limit each route really gets is its row in
 * {@link ROUTE_OWNED_BODY_PARSERS}.
 *
 * **Every Host and Origin check stays in front of the parse, on purpose.** After
 * {@link exitRouterOnPreflight} (an OPTIONS leaves at once and gets its CORS
 * answer downstream), the router's first layer is a path-less `use` of
 * {@link sdkRequestGateFor} — a copy of
 * the SDK sub-app's own first layers (Host, then Origin) — so it runs before any route layer
 * decodes a `:ref` param, and every request reaching it would have hit the
 * identical checks one layer later anyway: no refusal changes. Then each
 * route runs `lanAwareApiMiddleware` before its parser. The two accept sets
 * cannot be compared: the SDK's `localhostHostValidation` rejects
 * `tauri.localhost`, while `isHostAllowed` rejects `localhost`.
 * Neither is redundant — do not "simplify" one away.
 *
 * **Who can impose the larger ceilings.** A foreign-origin `application/json`
 * POST needs a CORS preflight, which `mw` answers without granting; a
 * `text/plain` body is not parsed by `express.json` at all. But
 * `LOCALHOST_ORIGIN_RE` admits `http://127.0.0.1` on ANY port, so a local
 * process or a page served from 127.0.0.1 can make a route buffer up to its
 * row's limit (70 MB on upload, 8 MB on reload). That is not a new trust
 * boundary — that origin can already open, save and convert files — and the
 * handler-level `assertOriginAllowlisted` / `assertLoopbackForMutation` still
 * run after the parse, exactly as before.
 *
 * **Two exceptions: the four local-model POSTs and the Codex wake setting's** (kind
 * `models-own-window`, #2404) **and the licence activate and deactivate**
 * (kinds `license` and `license-remove`, #2707). For those the origin decision
 * is made in THIS router, between `mw` and the parser, so a request that is not
 * from Tandem's own window (or, for the licence, an Origin-less local caller)
 * is answered 403 `OWN_WINDOW_ONLY` before a byte of its body is parsed. They
 * are the only refusals here that are not a Host, Origin, parse or size error.
 *
 * Pinned by `tests/server/api-body-limit.test.ts` (runtime limits, gate
 * ordering, the router's shape, and this table against the registrations).
 */
import {
  type CreateMcpExpressAppOptions,
  hostHeaderValidation,
  localhostHostValidation,
  localhostOriginValidation,
  originValidation,
} from "@modelcontextprotocol/express";
import { localhostAllowedOrigins } from "@modelcontextprotocol/server";
import express, { type Router } from "express";

import {
  API_ACP_CANCEL,
  API_ACP_MANAGED_AGENT,
  API_ACP_PERMISSIONS_DECIDE,
  API_ACP_RELAUNCH,
  API_ACP_SETTINGS,
  API_ACP_START,
  API_ACP_STOP,
} from "../../shared/acp/contract.js";
import {
  API_ANNOTATION_REPLY,
  API_APPLY_CHANGES,
  API_BACKUPS_ACKNOWLEDGE,
  API_BACKUPS_RESTORE,
  API_CLOSE,
  API_CONVERT,
  API_DOCUMENT_MAKE_EDITABLE,
  API_DOCUMENT_RELOAD,
  API_EXTERNAL_CONFLICT_RESOLVE,
  API_LICENSE_ACTIVATE,
  API_LICENSE_DEACTIVATE,
  API_MODE_RELEASE,
  API_OPEN,
  API_PMD_COMMENTS,
  API_READ_ONLY_FILE_RESOLVE,
  API_REMOVE_ANNOTATION,
  API_RENAME,
  API_ROTATE_TOKEN,
  API_SAVE,
  API_SCRATCHPAD,
  API_SESSIONS_CLEAR,
  API_SESSIONS_DELETE,
  API_UPLOAD,
  API_WINDOW_COPY,
} from "../../shared/api-paths.js";
import { API_CODEX_WAKE } from "../../shared/codex/contract.js";
import { TAURI_HOSTNAME } from "../../shared/constants.js";
import { API_INTEGRATIONS, API_INTEGRATIONS_APPLY } from "../../shared/integrations/contract.js";
import {
  API_MODELS,
  API_MODELS_CHAT_ANSWERER,
  API_MODELS_LOCAL_SETTINGS,
} from "../../shared/models/contract.js";
import { API_INTEGRATIONS_SECRET } from "../integrations/api-routes.js";
import { API_MODELS_SECRET } from "../models/api-routes.js";
import { rejectOversizeLicenseBody, scratchpadJsonBody } from "./api-routes.js";
import type { Handler } from "./routes/_shared.js";
import { windowCopyBody } from "./routes/window-copy.js";

/** The `createMcpExpressApp` options that decide which requests it refuses. */
export type SdkRequestGateOptions = Pick<
  CreateMcpExpressAppOptions,
  "allowedHosts" | "allowedOrigins"
> & { host: string };

/**
 * What Tandem's own SDK sub-app is created with. One value for both the
 * sub-app and {@link sdkRequestGateFor}, so they cannot be given different lists.
 *
 * - `allowedHosts`, only on a non-loopback bind: activates the SDK's Host check
 *   for `/mcp`. authMiddleware's loopback bypass runs before it, so without the
 *   list a rebound name would pass. The SDK compares `URL.hostname`, so these
 *   are bare hostnames, no port.
 * - `allowedOrigins`, always: since v2 the sub-app also refuses a foreign
 *   `Origin` (403), and its default list is localhost names only. The Windows
 *   desktop window is `http://tauri.localhost` and the sub-app sits in front of
 *   every `/api` route, so on the default the desktop app could make no call at
 *   all (#1505). It matches hostnames, any scheme and port: this is the outer
 *   check, and the per-route origin gates still decide exactly.
 */
export function sdkAppOptionsFor(host: string, resolvedLanIP?: string): SdkRequestGateOptions {
  const names = [...localhostAllowedOrigins(), TAURI_HOSTNAME];
  if (!resolvedLanIP) return { host, allowedOrigins: names };
  const withLan = [...names, resolvedLanIP];
  return { host, allowedHosts: withLan, allowedOrigins: withLan };
}

const SDK_LOCALHOST_BINDS = ["127.0.0.1", "localhost", "::1"];

/**
 * The SDK sub-app's Host and Origin checks, rebuilt from the same inputs.
 *
 * A copy of `createMcpExpressApp`'s two branches (`@modelcontextprotocol/express`),
 * in its order: Host, then Origin. For each, an explicit list wins; else a
 * localhost bind gets the localhost validator; else nothing. The SDK has
 * already logged its own all-interfaces warning for `0.0.0.0` / `::`, so this
 * does not repeat it.
 *
 * It is a copy, and a copy can drift: `tests/server/api-body-limit.test.ts`
 * builds both for every config and asserts identical answers, so an SDK
 * upgrade that changes a branch fails that suite instead of silently changing
 * which request the pre-parse router admits. The arms with no check are kept
 * for parity only — under `LAN_BIND_ENABLED = false` the bind backstop limits
 * `host` to a loopback name, so the shipped path always has both validators.
 */
export function sdkRequestGateFor({
  host,
  allowedHosts,
  allowedOrigins,
}: SdkRequestGateOptions): Handler {
  const gate = express.Router();
  const localBind = SDK_LOCALHOST_BINDS.includes(host);
  if (allowedHosts) gate.use(hostHeaderValidation(allowedHosts));
  else if (localBind) gate.use(localhostHostValidation());
  if (allowedOrigins) gate.use(originValidation(allowedOrigins));
  else if (localBind) gate.use(localhostOriginValidation());
  return gate;
}

/** How a listed route's body is parsed. See {@link ROUTE_OWNED_BODY_PARSERS}. */
export type RouteBodyKind =
  | "upload"
  | "reload"
  | "scratchpad"
  | "window-copy"
  | "license"
  | "license-remove"
  | "small"
  | "models-own-window"
  | "acp-own-window";

/**
 * Every `/api` POST route whose registration carries its own body parser, and
 * the parser this router actually gives it. POST only — the router registers
 * no other method, and the test pins that every matched registration is a POST.
 *
 * - `upload` (70 MB, the `largeBody` passed in): `/api/upload` only. The
 *   browser sends whole files as JSON, base64 for binary formats, and
 *   `MAX_FILE_SIZE` is 16 MB; `openFromUpload` still enforces that. Kept at
 *   70 MB when the file limit fell from 50 MB (#1982): text arrives as a JSON
 *   string, and escaping expands it, so a smaller parser would refuse ordinary
 *   text uploads with `PAYLOAD_TOO_LARGE` instead of `FILE_TOO_LARGE`. 70 MB
 *   covers a 16 MB file at up to ~4.3x: base64 (1.33x) and the 2x of newlines
 *   and quotes, but not the 6x of a file made mostly of control characters
 *   (`\u00XX`, up to 96 MB). Such a file over ~11.6 MB gets the 413
 *   `PAYLOAD_TOO_LARGE`; the limit is not raised for it.
 * - `reload` (8 MB): the source-view commit. The handler caps markdown at
 *   1,000,000 UTF-8 bytes, and JSON escaping can expand that up to 6x.
 * - `scratchpad`: the route's own `scratchpadJsonBody` (1 MiB, own 413/400).
 * - `window-copy` (64 MiB, `MAX_SYNC_PAYLOAD_BYTES`): a window's Y.Doc state as
 *   raw bytes (#2837), so the limit is the one a sync frame of the same state
 *   already has. Only `application/octet-stream` is read; like JSON, a foreign
 *   page cannot send that without a preflight.
 * - `license` (activate): the own-window test first (#2707, so a refused
 *   page's body is never read), then the declared-length check, then a 64 KB
 *   parse, so a chunked body is capped at the same 64 KB the declared-length
 *   check refuses.
 * - `license-remove` (deactivate, 100 kB after the own-window test, #2707):
 *   `small`'s parser behind the same own-window test, and not the activate
 *   chain, whose 413 speaks of a licence key.
 * - `small` (100 kB): ids, flags, a path, a config or a secret.
 *   100 kB is the ceiling these routes already had under the SDK's parser, so
 *   they see no change. Listed explicitly rather than left to the SDK, so the
 *   limit does not depend on an SDK default and this table stays complete.
 *
 * - `models-own-window` (100 kB, after the own-window test): the four
 *   local-model POSTs (#2404, #2778) and the "wake Codex" setting. Their `Origin` must be one of Tandem's
 *   own page origins, and that is decided HERE, before the parser, so
 *   a refused request's body is never read. The handlers decide again.
 * - `acp-own-window` (100 kB, after `acpOwnWindowGate`): the mutating ACP
 *   routes (ADR-060). Passes through while `!acpEnabled()` so dark builds
 *   answer `404`; when lit, enforces own-window + D5 desktop secret before
 *   reading the body.
 *
 * Adding a route-level parser to a registration without a row here makes it
 * dead code; the test fails on that.
 */
export const ROUTE_OWNED_BODY_PARSERS: Readonly<Record<string, RouteBodyKind>> = Object.freeze({
  [API_UPLOAD]: "upload",
  [API_DOCUMENT_RELOAD]: "reload",
  [API_SCRATCHPAD]: "scratchpad",
  [API_WINDOW_COPY]: "window-copy",
  [API_LICENSE_ACTIVATE]: "license",
  [API_LICENSE_DEACTIVATE]: "license-remove",
  [API_MODE_RELEASE]: "small",
  [API_OPEN]: "small",
  [API_CLOSE]: "small",
  [API_SAVE]: "small",
  [API_RENAME]: "small",
  [API_CONVERT]: "small",
  [API_APPLY_CHANGES]: "small",
  [API_BACKUPS_RESTORE]: "small",
  [API_BACKUPS_ACKNOWLEDGE]: "small",
  [API_EXTERNAL_CONFLICT_RESOLVE]: "small",
  [API_READ_ONLY_FILE_RESOLVE]: "small",
  [API_PMD_COMMENTS]: "small",
  [API_DOCUMENT_MAKE_EDITABLE]: "small",
  [API_ANNOTATION_REPLY]: "small",
  [API_REMOVE_ANNOTATION]: "small",
  [API_SESSIONS_DELETE]: "small",
  [API_SESSIONS_CLEAR]: "small",
  [API_ROTATE_TOKEN]: "small",
  [API_INTEGRATIONS]: "small",
  [API_INTEGRATIONS_APPLY]: "small",
  [API_INTEGRATIONS_SECRET]: "small",
  [API_MODELS]: "models-own-window",
  [API_MODELS_LOCAL_SETTINGS]: "models-own-window",
  [API_MODELS_CHAT_ANSWERER]: "models-own-window",
  [API_CODEX_WAKE]: "models-own-window",
  [API_MODELS_SECRET]: "models-own-window",
  [API_ACP_START]: "acp-own-window",
  [API_ACP_STOP]: "acp-own-window",
  [API_ACP_RELAUNCH]: "acp-own-window",
  [API_ACP_CANCEL]: "acp-own-window",
  [API_ACP_PERMISSIONS_DECIDE]: "acp-own-window",
  [API_ACP_MANAGED_AGENT]: "acp-own-window",
  [API_ACP_SETTINGS]: "acp-own-window",
});

export const reloadBodyParser: Handler = express.json({ limit: "8mb" });
export const smallBodyParser: Handler = express.json({ limit: "100kb" });
export const licenseBodyParser: Handler = express.json({ limit: "64kb" });

/** The router's first layer: an OPTIONS request exits it untouched (see below). */
export const exitRouterOnPreflight: Handler = (req, _res, next) => {
  if (req.method === "OPTIONS") next("router");
  else next();
};

function pathsOf(kind: RouteBodyKind): string[] {
  return Object.entries(ROUTE_OWNED_BODY_PARSERS)
    .filter(([, k]) => k === kind)
    .map(([path]) => path);
}

export interface ApiBodyPreParserDeps {
  /** {@link sdkRequestGateFor} over the SDK sub-app's own options. */
  sdkRequestGate: Handler;
  /** The same `lanAwareApiMiddleware` the registrations use. */
  mw: Handler;
  /** The 70 MB parser — given to `/api/upload` only. */
  largeBody: Handler;
  /**
   * `ownWindowGate(policy)` from `models/own-window.ts`: refuses a request to
   * the four local-model POSTs that is not from Tandem's own window
   * (#2404), before its body is parsed. Required, so the four routes cannot be
   * registered here without it.
   */
  modelsOwnWindowGate: Handler;
  /**
   * `licenceOwnWindowGate(policy, verb)` from `models/own-window.ts`, one per
   * route: refuses a licence activate or deactivate that is not from Tandem's
   * own window or an Origin-less local caller (#2707), before its body is
   * parsed. Required.
   */
  licenceActivateGate: Handler;
  licenceRemoveGate: Handler;
  /**
   * `acpOwnWindowGate(policy)` from `acp/desktop-token.ts`: passes through
   * when `!acpEnabled()` and enforces own-window + D5 desktop secret when lit.
   */
  acpOwnWindowGate: Handler;
}

export function createApiBodyPreParser({
  sdkRequestGate,
  mw,
  largeBody,
  modelsOwnWindowGate,
  licenceActivateGate,
  licenceRemoveGate,
  acpOwnWindowGate,
}: ApiBodyPreParserDeps): Router {
  const router = express.Router();
  router.use(exitRouterOnPreflight);
  router.use(sdkRequestGate);
  router.post(pathsOf("upload"), mw, largeBody);
  router.post(pathsOf("reload"), mw, reloadBodyParser);
  router.post(pathsOf("scratchpad"), mw, scratchpadJsonBody);
  router.post(pathsOf("window-copy"), mw, windowCopyBody);
  router.post(
    pathsOf("license"),
    mw,
    licenceActivateGate,
    rejectOversizeLicenseBody,
    licenseBodyParser,
  );
  router.post(pathsOf("license-remove"), mw, licenceRemoveGate, smallBodyParser);
  router.post(pathsOf("small"), mw, smallBodyParser);
  router.post(pathsOf("models-own-window"), mw, modelsOwnWindowGate, smallBodyParser);
  router.post(pathsOf("acp-own-window"), mw, acpOwnWindowGate, smallBodyParser);
  return router;
}
