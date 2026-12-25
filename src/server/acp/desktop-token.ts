import { timingSafeEqual } from "node:crypto";
import type { Request, Response } from "express";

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

export function desktopAcpTokenRequired(argv: readonly string[] = process.argv): boolean {
  return isTauriSidecar(argv);
}

function presentedToken(
  req: Pick<Request, "headers" | "query">,
  allowQueryParam: boolean,
): string | undefined {
  const header = req.headers[TANDEM_DESKTOP_ACP_HEADER];
  if (typeof header === "string") return header;
  const query = allowQueryParam ? req.query?.desktopToken : undefined;
  return typeof query === "string" ? query : undefined;
}

export function verifyDesktopAcpToken(
  req: Pick<Request, "headers" | "query">,
  opts?: { allowQueryParam?: boolean; argv?: readonly string[]; env?: NodeJS.ProcessEnv },
): boolean {
  const env = opts?.env ?? process.env;
  if (!desktopAcpTokenRequired(opts?.argv ?? process.argv)) return true;
  const expected = env[TANDEM_DESKTOP_ACP_TOKEN_ENV];
  if (typeof expected !== "string" || expected.length === 0) return false;
  const presented = presentedToken(req, opts?.allowQueryParam === true);
  if (!presented) return false;
  const a = Buffer.from(presented, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** The refusal in the assistant's words: these routes share the models' rule,
 *  not their subject. On the desktop the token is what a browser tab lacks. */
export function refuseAcpNotOwnWindow(res: Response): void {
  const where = desktopAcpTokenRequired() ? "the Tandem desktop app" : "Tandem's own window";
  refuseNotOwnWindow(res, `The assistant Tandem runs can only be controlled in ${where}.`);
}

/**
 * Own-window + D5 desktop-token gate for `/api/acp/*` POST routes, registered
 * ahead of the body parser.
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
      refuseAcpNotOwnWindow(res);
      return;
    }
    next();
  };
}
