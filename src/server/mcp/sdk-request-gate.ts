/**
 * The Host and Origin checks in front of everything Tandem's HTTP server serves
 * except `/health` and the `/.well-known` metadata.
 *
 * **Why not `createMcpExpressApp`.** That helper bundles these two checks with
 * an `express.json()` of its own at body-parser's 100 kB default. Mounted at the
 * root for the checks, it also read every `/api` body first, and body-parser
 * skips a stream that is already read, so every route's own parser and size
 * limit was dead code (#1981, #2304). Tandem needs the checks everywhere and
 * the parser on `/mcp` alone, so it takes the checks from here and names its
 * parsers per route (`body-parsers.ts`).
 *
 * **It must be mounted path-less, above `/mcp`, every `/api` route and the
 * static client.** The per-route `lanAwareApiMiddleware` does not replace it:
 * static files have no other Host check, and the two accept sets cannot be
 * compared (the SDK's `localhostHostValidation` rejects `tauri.localhost`,
 * while `isHostAllowed` rejects `localhost`). Neither is redundant.
 */
import { isIPv6 } from "node:net";
import {
  type CreateMcpExpressAppOptions,
  hostHeaderValidation,
  localhostHostValidation,
  localhostOriginValidation,
  originValidation,
} from "@modelcontextprotocol/express";
import { localhostAllowedOrigins } from "@modelcontextprotocol/server";
import express from "express";

import { TAURI_HOSTNAME } from "../../shared/constants.js";
import type { Handler } from "./routes/_shared.js";

/** The `createMcpExpressApp` options that decide which requests it refuses. */
export type SdkRequestGateOptions = Pick<
  CreateMcpExpressAppOptions,
  "allowedHosts" | "allowedOrigins"
> & { host: string };

/**
 * The Host and Origin lists for Tandem's HTTP server.
 *
 * - `allowedHosts`, only on a non-loopback bind: activates the SDK's Host check
 *   on every path. authMiddleware's loopback bypass runs before it, so without the
 *   list a rebound name would pass. The SDK compares `URL.hostname`, so these
 *   are bare hostnames, no port.
 * - `allowedOrigins`, always: since SDK v2 a foreign `Origin` is refused too
 *   (403), and the default list is localhost names only. The Windows desktop
 *   window is `http://tauri.localhost` and this gate sits in front of every
 *   `/api` route, so on the default the desktop app could make no call at
 *   all (#1505). It matches hostnames, any scheme and port: this is the outer
 *   check, and the per-route origin gates still decide exactly.
 */
export function sdkAppOptionsFor(host: string, resolvedLanIP?: string): SdkRequestGateOptions {
  const names = [...localhostAllowedOrigins(), TAURI_HOSTNAME];
  if (!resolvedLanIP) return { host, allowedOrigins: names };
  // `URL.hostname` keeps an IPv6 address's brackets.
  const withLan = [...names, isIPv6(resolvedLanIP) ? `[${resolvedLanIP}]` : resolvedLanIP];
  return { host, allowedHosts: withLan, allowedOrigins: withLan };
}

const SDK_LOCALHOST_BINDS = ["127.0.0.1", "localhost", "::1"];

/**
 * The MCP SDK's Host and Origin checks, without the rest of its Express app.
 *
 * A copy of `createMcpExpressApp`'s two branches (`@modelcontextprotocol/express`),
 * in its order: Host, then Origin. For each, an explicit list wins; else a
 * localhost bind gets the localhost validator; else nothing. The bind warning
 * the SDK logs for `0.0.0.0` / `::` is not repeated: `bind-check.ts` owns that.
 *
 * It is a copy, and a copy can drift: `tests/server/api-body-limit.test.ts`
 * builds both for every config and asserts identical answers, so an SDK
 * upgrade that changes a branch fails that suite. The arms with no check are
 * kept for parity only: under `LAN_BIND_ENABLED = false` the bind backstop
 * limits `host` to a loopback name, so the shipped path always has both.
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
