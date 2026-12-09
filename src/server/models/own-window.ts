/**
 * Who may change the local-model settings (#2404, Bryan's decision 2026-11-11:
 * "only Tandem's own window can change them").
 *
 * `POST /api/models` and `POST /api/models/local-settings` decide which local
 * model answers chat and whether it may comment. The shared origin allowlist
 * (`isLocalhostOrigin`) admits `127.0.0.1` and `tauri.localhost` on ANY port,
 * so a web page served from another port on this computer passed it. The one
 * thing such a page cannot choose is the `Origin` its browser sets, so these
 * two routes accept a request only when that header is EXACTLY one of Tandem's
 * own page origins:
 *
 *  - the page this server serves, as a browser serialises its origin:
 *    `http://127.0.0.1:<the port actually bound>` — and only when the listener
 *    really is on `127.0.0.1`. On a `::1` bind another server could hold
 *    `127.0.0.1:<the same port>`, and its pages would otherwise be "own";
 *  - the desktop WebView, with no port: `http://tauri.localhost`,
 *    `https://tauri.localhost`, `tauri://localhost` — and only on a server
 *    that IS the desktop app's sidecar (`isTauriSidecar`, read from argv, which
 *    a web page cannot set and a child process does not inherit). An npm
 *    install's server has no desktop window, so it has no reason to accept
 *    those origins; accepting them there would let content on port 80 or 443
 *    of this computer, browsed as `tauri.localhost`, write silently as "the
 *    user". A missing or wrong signal fails toward refusing.
 *
 * A missing `Origin` is refused by the model routes (the licence routes'
 * `mayUseLicenceRoutes`, below, admits one, and says why). Nothing here reads `Host` (the Host allowlist
 * runs in front, in `apiMiddleware`), and nothing here uses the allowlist's
 * pattern. Do not loosen this test to make something else work.
 *
 * **The development allowance.** The Vite dev client (`:5173`), the
 * `dev:tauri` window and the E2E client are not Tandem's own page by that
 * rule. `TANDEM_MODELS_DEV_ORIGIN` names exactly ONE extra origin, read from
 * the server's environment at start — which a web page cannot set. It is
 * honoured only by a server run from source, or by a release build that the
 * E2E harness's launcher started (`dev-allowance-build.ts`); any other run of
 * a release build ignores it and logs one line, so a variable inherited from
 * an exported shell or a profile no longer opens it (#2410, ADR-039 P9, V15).
 * A write it admits is NOT an own-window write: it still raises the notices,
 * because any page served on that port gets it.
 *
 * What this does not stop is in docs/security.md (#2410): a process running as
 * the user, content on port 80 or 443 presenting `tauri.localhost`, script in
 * Tandem's own origin, a browser extension.
 *
 * The licence routes reuse the same test for reads and writes
 * (`mayUseLicenceRoutes`, below), so the development allowance also reaches
 * them.
 *
 * Lives in `models/` so the routes can import it; it imports nothing from
 * `local-model/`.
 */

import type { Request, Response } from "express";
import { TAURI_HOSTNAME, TAURI_LINUX_ORIGIN } from "../../shared/constants.js";
import {
  ERROR_CODE_OWN_WINDOW_ONLY,
  isLoopbackDevOrigin,
  MODELS_DEV_ORIGIN_ENV,
  OWN_WINDOW_ONLY_MESSAGE,
} from "../../shared/models/contract.js";
import type { Handler } from "../mcp/routes/_shared.js";
import { npmCliSharesAppDataRoot } from "../platform.js";
import type { DevAllowanceBuild } from "./dev-allowance-build.js";

/** How an accepted write got in. Only `own-window` is the user's own change. */
export type ModelsWriteSource = "own-window" | "allowance";

/** Where the HTTP server is actually listening, or null before it is. */
export interface BoundAddress {
  address: string;
  port: number;
}

/** The desktop WebView's origins. Exact strings, never a port. */
const TAURI_ORIGINS: readonly string[] = [
  `http://${TAURI_HOSTNAME}`,
  `https://${TAURI_HOSTNAME}`,
  TAURI_LINUX_ORIGIN,
];

/** Is `origin` one of the desktop WebView's origins? Exact strings only. */
export function isDesktopWindowOrigin(origin: unknown): boolean {
  return typeof origin === "string" && TAURI_ORIGINS.includes(origin);
}

/**
 * Every origin that is Tandem's own page for a server bound at `bound`.
 * `desktop` says whether this server is the desktop app's sidecar; only then
 * are the WebView's origins among them.
 */
export function ownWindowOrigins(bound: BoundAddress | null, desktop: boolean): string[] {
  const origins = desktop ? [...TAURI_ORIGINS] : [];
  if (
    bound !== null &&
    bound.address === "127.0.0.1" &&
    Number.isInteger(bound.port) &&
    bound.port >= 1 &&
    bound.port <= 65535
  ) {
    // The way a browser serialises it: the default port is omitted.
    origins.push(bound.port === 80 ? "http://127.0.0.1" : `http://127.0.0.1:${bound.port}`);
  }
  return origins;
}

export interface OwnWindowPolicy {
  /** How this request may write, or null when it may not. */
  classify(req: Pick<Request, "headers">): ModelsWriteSource | null;
}

export interface OwnWindowPolicyOptions {
  /** The listener's real address and port; null until it is listening. */
  getBound: () => BoundAddress | null;
  /** The one extra origin from {@link resolveModelsDevOrigin}, or null. */
  allowance?: string | null;
  /**
   * Is this server the desktop app's sidecar? Required, with no default: the
   * WebView's origins are accepted only when it is, and a caller that forgot
   * to say must not get either answer by accident. Production passes
   * `isTauriSidecar()`.
   */
  desktop: boolean;
}

export function createOwnWindowPolicy(opts: OwnWindowPolicyOptions): OwnWindowPolicy {
  const allowance = opts.allowance ?? null;
  return {
    classify(req) {
      // One header, one string. Node joins repeated `Origin` headers with
      // ", ", which matches nothing below.
      const origin = req.headers?.origin;
      if (typeof origin !== "string" || origin.length === 0) return null;
      if (ownWindowOrigins(opts.getBound(), opts.desktop === true).includes(origin)) {
        return "own-window";
      }
      if (allowance !== null && origin === allowance) return "allowance";
      return null;
    },
  };
}

/**
 * May this request READ a local-model setting? Three reads use it (#1123): who
 * answers chat (`GET /api/models/chat-answerer`), and — once local models are
 * on, since item 31's review — `GET /api/models/local-settings` and
 * `GET /api/models` (the saved models; while dark that read is not gated by
 * this). The same decision as a write, for a request that carries an `Origin`. A browser
 * sends none on a same-origin GET, so the npm install's own page is admitted
 * by `Sec-Fetch-Site: same-origin` instead — a header a web page cannot set
 * (the notify stream's own-window test uses the same pair). Anything else is
 * refused: the shared CORS middleware reflects `Access-Control-Allow-Origin`
 * for `127.0.0.1` on ANY port, so CORS alone would let a page on another port
 * read the answer. A browser that sends no `Sec-Fetch-Site` cannot read it.
 */
export function mayReadOwnWindowSetting(
  policy: OwnWindowPolicy,
  req: Pick<Request, "headers">,
): boolean {
  const origin = req.headers?.origin;
  if (typeof origin === "string") return policy.classify(req) !== null;
  return req.headers?.["sec-fetch-site"] === "same-origin";
}

/**
 * May this request see, or change, the licence on this device: the licensee's
 * email and the update-entitlement licence id that `GET /api/license/status`
 * carries, and the activate and deactivate routes? The licence routes' twin of
 * {@link mayReadOwnWindowSetting}, made the same way and for the same reason:
 * the shared CORS middleware reflects `Access-Control-Allow-Origin` for
 * `127.0.0.1` on ANY port, so a page served from another local port could read
 * the email, and remove or replace the licence (the #1199 dry run, 2026-12-09;
 * Bryan's pick "Fix it before 1.0").
 *
 * - A request that carries an `Origin` must be Tandem's own window, by the
 *   exact test above (the desktop WebView on the desktop sidecar, the page this
 *   server serves, or the one development allowance).
 * - A request with no `Origin` is admitted unless it says it came from another
 *   site. This arm differs from {@link mayReadOwnWindowSetting} on purpose: the
 *   desktop updater's probe (reqwest, `src-tauri/src/lib.rs`), `tandem doctor`
 *   and the `tandem activate` / `deactivate` CLI send neither `Origin` nor
 *   `Sec-Fetch-Site`, and must keep the full answer. Every CORS read carries
 *   `Origin`, so a browser request without one is the npm install's own page
 *   (`Sec-Fetch-Site: same-origin`) or a no-cors request whose answer another
 *   page cannot read. A `Sec-Fetch-Site` other than `same-origin` or `none` is
 *   refused all the same, so this does not rest on every engine sending
 *   `Origin`.
 *
 * `policy` may be absent (a test, or a server built without one): then any
 * `Origin` is refused, which fails toward the scrubbed answer.
 */
export function mayUseLicenceRoutes(
  policy: OwnWindowPolicy | undefined,
  req: Pick<Request, "headers">,
): boolean {
  if (req.headers?.origin !== undefined) {
    return policy !== undefined && policy.classify(req) !== null;
  }
  const site = req.headers?.["sec-fetch-site"];
  return site === undefined || site === "same-origin" || site === "none";
}

/** Answer the refusal. Says why in words a person can act on. */
export function refuseNotOwnWindow(res: Response): void {
  res.status(403).json({
    error: "FORBIDDEN",
    code: ERROR_CODE_OWN_WINDOW_ONLY,
    message: OWN_WINDOW_ONLY_MESSAGE,
  });
}

/**
 * The same decision as a middleware, for the body pre-parser: it runs before
 * any body is read, so a refused request's body is never parsed — this is the
 * only place that is guaranteed. The handlers decide again for themselves:
 * that call is what learns how the write got in.
 */
export function ownWindowGate(policy: OwnWindowPolicy): Handler {
  return (req, res, next) => {
    if (policy.classify(req) === null) {
      refuseNotOwnWindow(res);
      return;
    }
    next();
  };
}

/**
 * The own-window refusal for licence activate and deactivate (#2707). The caller
 * is on this computer (it passed loopback), so "use the computer running Tandem"
 * would be false; it carries the models routes' `OWN_WINDOW_ONLY` code so a
 * client can tell this refusal from the others.
 */
export function refuseLicenceNotOwnWindow(res: Response, verb: "activated" | "removed"): void {
  res.status(403).json({
    error: "FORBIDDEN",
    code: ERROR_CODE_OWN_WINDOW_ONLY,
    message: `A license can only be ${verb} from Tandem's own window (Settings → License)${
      npmCliSharesAppDataRoot()
        ? `, or with \`tandem ${verb === "activated" ? "activate" : "deactivate"}\``
        : ""
    }.`,
  });
}

/**
 * {@link mayUseLicenceRoutes} as a middleware for the body pre-parser, so a
 * refused licence POST's body is never parsed (the twin of {@link ownWindowGate}).
 * One gate per route, with its verb fixed, because Express's route matching
 * ignores case and a trailing slash and an exact path test would not. The
 * handlers decide again for themselves.
 */
export function licenceOwnWindowGate(
  policy: OwnWindowPolicy,
  verb: "activated" | "removed",
): Handler {
  return (req, res, next) => {
    if (!mayUseLicenceRoutes(policy, req)) {
      refuseLicenceNotOwnWindow(res, verb);
      return;
    }
    next();
  };
}

/** The pre-parse gates over one policy, spread into `createApiBodyPreParser`'s deps. */
export function ownWindowGates(policy: OwnWindowPolicy): {
  modelsOwnWindowGate: Handler;
  licenceActivateGate: Handler;
  licenceRemoveGate: Handler;
} {
  return {
    modelsOwnWindowGate: ownWindowGate(policy),
    licenceActivateGate: licenceOwnWindowGate(policy, "activated"),
    licenceRemoveGate: licenceOwnWindowGate(policy, "removed"),
  };
}

export interface ModelsDevOrigin {
  /** The one extra origin, or null when the allowance is not active. */
  origin: string | null;
  /** One line for the server log; null when the variable is unset. */
  log: string | null;
}

/** The one line a release build logs when the variable is set (R2.3). Never carries the value. */
const MODELS_DEV_ORIGIN_IGNORED_LOG = `[Tandem] ${MODELS_DEV_ORIGIN_ENV} is set but ignored: a release build of Tandem accepts local-model settings, and licence changes and details, from Tandem's own window only. The variable works with a server run from source (npm run dev:server or npm run dev:standalone).`;

/**
 * Read `TANDEM_MODELS_DEV_ORIGIN`. Exactly one origin: a loopback page
 * (`http://127.0.0.1:<port>`, an explicit port from 1 to 65535 other than 80,
 * which a browser never writes) or one of the WebView forms. `*`, `null`, a
 * list, a port range, a prefix, a path, `localhost`, another host: refused,
 * and the allowance is not active. A refused value never stops the server.
 *
 * `build` is required, with no default (the `desktop` option's convention): a
 * release build ignores any set value, without validating or echoing it, and
 * says so in one line. Production passes `devAllowanceBuild(process.argv)`.
 */
export function resolveModelsDevOrigin(
  raw: string | undefined,
  build: DevAllowanceBuild,
): ModelsDevOrigin {
  if (raw === undefined) return { origin: null, log: null };
  if (build === "release") return { origin: null, log: MODELS_DEV_ORIGIN_IGNORED_LOG };
  const shown = JSON.stringify(raw.length > 80 ? `${raw.slice(0, 80)}…` : raw);
  const refused = (why: string): ModelsDevOrigin => ({
    origin: null,
    log: `[Tandem] ${MODELS_DEV_ORIGIN_ENV}=${shown} was refused (${why}). The development allowance is NOT active: local-model settings, and the licence on this device, can be changed from Tandem's own window only.`,
  });
  if (TAURI_ORIGINS.includes(raw)) {
    return {
      origin: raw,
      log: `[Tandem] ${MODELS_DEV_ORIGIN_ENV} is set: local-model settings can also be changed from ${raw} (the desktop window's origin; the desktop app's own server accepts it already). This is for development and tests only; any page presenting that origin can change them. It also lets that page see this device's licence (the licensee's email and licence id) and activate or remove it.`,
    };
  }
  if (!isLoopbackDevOrigin(raw)) {
    return refused(
      "it must be exactly one origin of the form http://127.0.0.1:<port> (a port from 1 to 65535, not 80), with no path, list, range or wildcard",
    );
  }
  return {
    origin: raw,
    log: `[Tandem] ${MODELS_DEV_ORIGIN_ENV} is set: local-model settings can also be changed from ${raw}. This is for development and tests only; any page served there can change them. It also lets that page see this device's licence (the licensee's email and licence id) and activate or remove it.`,
  };
}
