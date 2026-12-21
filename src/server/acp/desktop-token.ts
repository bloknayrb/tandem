import { timingSafeEqual } from "node:crypto";
import type { Request } from "express";

import {
  TANDEM_DESKTOP_ACP_HEADER,
  TANDEM_DESKTOP_ACP_TOKEN_ENV,
} from "../../shared/acp/contract.js";
import type { Handler } from "../mcp/routes/_shared.js";
import { type OwnWindowPolicy, refuseNotOwnWindow } from "../models/own-window.js";
import { isTauriSidecar } from "../platform.js";
import { acpEnabled } from "./acp-flag.js";

/**
 * Desktop-only per-launch shared secret guard for `/api/acp/*` (ADR-060 D5).
 *
 * When running as the Tauri desktop sidecar (`isTauriSidecar()`), the Rust shell
 * generates a 256-bit random hex token at launch, injects it into the sidecar's
 * `TANDEM_DESKTOP_ACP_TOKEN` env var (stripped from child processes by
 * `childEnv()`), and exposes it to the trusted WebView via Tauri IPC. Every
 * gated ACP request on a desktop sidecar must present that exact token in
 * `X-Tandem-Desktop-Acp-Token` (or `desktopToken` query param ONLY for
 * `EventSource` on the permission stream, which cannot set custom headers).
 */

export function desktopAcpTokenRequired(
  argv: readonly string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const expected = env[TANDEM_DESKTOP_ACP_TOKEN_ENV];
  return isTauriSidecar(argv) && typeof expected === "string" && expected.length > 0;
}

export function verifyDesktopAcpToken(
  req: Pick<Request, "headers" | "query">,
  opts?: { allowQueryParam?: boolean; argv?: readonly string[]; env?: NodeJS.ProcessEnv },
): boolean {
  const env = opts?.env ?? process.env;
  if (!desktopAcpTokenRequired(opts?.argv ?? process.argv, env)) return true;
  const expected = env[TANDEM_DESKTOP_ACP_TOKEN_ENV] as string;
  const rawHeader = req.headers[TANDEM_DESKTOP_ACP_HEADER];
  let presented: string | undefined = typeof rawHeader === "string" ? rawHeader : undefined;
  if (presented === undefined && opts?.allowQueryParam && req.query) {
    const q = (req.query as Record<string, unknown>).desktopToken;
    if (typeof q === "string") presented = q;
  }
  if (!presented) return false;
  const a = Buffer.from(presented, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Pre-parse own-window + D5 desktop-token gate for `/api/acp/*` POST routes.
 * Passes straight through while `!acpEnabled()` so dark builds return `404`
 * from the route handler rather than `403`.
 */
export function acpOwnWindowGate(policy: OwnWindowPolicy): Handler {
  return (req, res, next) => {
    if (!acpEnabled()) {
      next();
      return;
    }
    if (policy.classify(req) === null || !verifyDesktopAcpToken(req)) {
      refuseNotOwnWindow(res);
      return;
    }
    next();
  };
}
