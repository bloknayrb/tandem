import type { Express, Request, Response } from "express";

import {
  type AcpPermissionDecisionRequest,
  type AcpSettingsPatch,
  type AcpStatusResponse,
  API_ACP_CANCEL,
  API_ACP_MANAGED_AGENT,
  API_ACP_PERMISSIONS,
  API_ACP_PERMISSIONS_DECIDE,
  API_ACP_PERMISSIONS_STREAM,
  API_ACP_RELAUNCH,
  API_ACP_SETTINGS,
  API_ACP_START,
  API_ACP_STATUS,
  API_ACP_STOP,
  API_ACP_WORKING_DIRECTORY,
  ERROR_CODE_ACP_DISABLED,
  ERROR_CODE_ACP_INVALID_CWD,
  type ManagedAgentRequest,
} from "../../shared/acp/contract.js";
import { isLoopback } from "../auth/middleware.js";
import { assertLoopbackForMutation } from "../integrations/api-routes.js";
import { resolveRouteCwd } from "../launcher/supervisor.js";
import { sendAiRefusal } from "../license/ai-refusal.js";
import { type Handler, isLoopbackRequest, scrubPathForCaller } from "../mcp/routes/_shared.js";
import {
  mayReadOwnWindowSetting,
  type OwnWindowPolicy,
  refuseNotOwnWindow,
} from "../models/own-window.js";
import { resolveAppDataDir } from "../platform.js";
import { acpEnabled } from "./acp-flag.js";
import { readAcpSettings, updateAcpSettings } from "./acp-settings.js";
import { verifyDesktopAcpToken } from "./desktop-token.js";
import { getManagedAgent, setManagedAgent } from "./managed-agent.js";
import type { AcpSupervisor } from "./supervisor.js";

/**
 * HTTP API routes for managed ACP agents (OpenCode v1, ADR-060).
 *
 * Security gates:
 * - Every route answers `404` while `acpEnabled()` is false (ship dark).
 * - ALL mutating routes AND `GET /api/acp/permissions` AND
 *   `GET /api/acp/permissions/stream` enforce:
 *     1. loopback peer (`isLoopback` / `assertLoopbackForMutation`),
 *     2. Tandem's own window (`ownWindow`), AND
 *     3. D5 desktop shared-secret launch header on Tauri sidecars.
 * - `GET /api/acp/status` allowlist-scrubs paths and strips error detail for
 *   non-loopback callers.
 */

export interface AcpRoutesDeps {
  getSupervisor: () => AcpSupervisor | null;
  ownWindow: OwnWindowPolicy;
  appDataDir?: string;
  /** Called when managed agent switches to/from `"opencode"` so Claude supervisor stops or resumes. */
  onManagedAgentSwitched?: (agent: "claude" | "opencode") => Promise<void> | void;
}

function sendDisabled(res: Response): void {
  res.status(404).json({
    error: "NOT_FOUND",
    code: ERROR_CODE_ACP_DISABLED,
    message: "Managed ACP support is not enabled in this build.",
  });
}

function requireOwnWindowPost(req: Request, res: Response, ownWindow: OwnWindowPolicy): boolean {
  if (!acpEnabled()) {
    sendDisabled(res);
    return true;
  }
  if (assertLoopbackForMutation(req, res)) return true;
  if (ownWindow.classify(req) === null || !verifyDesktopAcpToken(req)) {
    refuseNotOwnWindow(res);
    return true;
  }
  return false;
}

function requireOwnWindowRead(
  req: Request,
  res: Response,
  ownWindow: OwnWindowPolicy,
  allowQueryToken = false,
): boolean {
  if (!acpEnabled()) {
    sendDisabled(res);
    return true;
  }
  if (!isLoopback(req.socket.remoteAddress)) {
    refuseNotOwnWindow(res);
    return true;
  }
  if (
    !mayReadOwnWindowSetting(ownWindow, req) ||
    !verifyDesktopAcpToken(req, { allowQueryParam: allowQueryToken })
  ) {
    refuseNotOwnWindow(res);
    return true;
  }
  return false;
}

function scrubStatusForCaller(req: Request, raw: AcpStatusResponse): AcpStatusResponse {
  if (isLoopbackRequest(req)) return raw;
  return {
    enabled: raw.enabled,
    managedAgent: raw.managedAgent,
    agentKind: raw.agentKind,
    state: raw.state,
    startMode: raw.startMode,
    pendingPermissionCount: raw.pendingPermissionCount,
    ...(raw.agentName ? { agentName: raw.agentName } : {}),
    ...(raw.workingDirectory
      ? { workingDirectory: scrubPathForCaller(req, raw.workingDirectory) }
      : {}),
    ...(raw.lastError ? { lastError: raw.lastError } : {}),
    ...(raw.refusal ? { refusal: raw.refusal } : {}),
  };
}

const MAX_SSE_SUBSCRIBERS = 16;
const VALID_START_MODES = new Set(["auto", "on-click", "off"]);

export function registerAcpRoutes(
  app: Express,
  largeBody: Handler,
  mw: Handler,
  deps: AcpRoutesDeps,
): void {
  const baseDir = deps.appDataDir ?? resolveAppDataDir();
  let activeSseSubscribers = 0;

  const darkOptions: Handler = (_req, res, next) => {
    if (!acpEnabled()) {
      sendDisabled(res);
      return;
    }
    next();
  };

  app.options(API_ACP_STATUS, darkOptions, mw);
  app.get(API_ACP_STATUS, mw, (req: Request, res: Response) => {
    if (!acpEnabled()) {
      sendDisabled(res);
      return;
    }
    const sup = deps.getSupervisor();
    const s: AcpStatusResponse = sup
      ? sup.status()
      : {
          enabled: true,
          managedAgent: getManagedAgent(),
          agentKind: "opencode",
          state: "stopped",
          startMode: readAcpSettings(baseDir).startMode,
          pendingPermissionCount: 0,
        };
    res.json(scrubStatusForCaller(req, s));
  });

  app.options(API_ACP_START, darkOptions, mw);
  app.post(API_ACP_START, mw, largeBody, async (req: Request, res: Response) => {
    if (requireOwnWindowPost(req, res, deps.ownWindow)) return;
    const sup = deps.getSupervisor();
    if (!sup) {
      res.status(503).json({ error: "UNAVAILABLE", message: "ACP supervisor is not initialized." });
      return;
    }
    const next = await sup.start({ force: true });
    if (next.state === "unlicensed" && next.refusal) {
      sendAiRefusal(res, {
        error: "LICENSE_REQUIRED",
        kind: next.refusal.reason,
        message: next.refusal.message,
      });
      return;
    }
    res.json(next);
  });

  app.options(API_ACP_STOP, darkOptions, mw);
  app.post(API_ACP_STOP, mw, largeBody, async (req: Request, res: Response) => {
    if (requireOwnWindowPost(req, res, deps.ownWindow)) return;
    const sup = deps.getSupervisor();
    if (sup) await sup.stop();
    res.json({ ok: true });
  });

  app.options(API_ACP_RELAUNCH, darkOptions, mw);
  app.post(API_ACP_RELAUNCH, mw, largeBody, async (req: Request, res: Response) => {
    if (requireOwnWindowPost(req, res, deps.ownWindow)) return;
    const sup = deps.getSupervisor();
    if (!sup) {
      res.status(503).json({ error: "UNAVAILABLE", message: "ACP supervisor is not initialized." });
      return;
    }
    const next = await sup.relaunch();
    if (next.state === "unlicensed" && next.refusal) {
      sendAiRefusal(res, {
        error: "LICENSE_REQUIRED",
        kind: next.refusal.reason,
        message: next.refusal.message,
      });
      return;
    }
    res.json(next);
  });

  app.options(API_ACP_CANCEL, darkOptions, mw);
  app.post(API_ACP_CANCEL, mw, largeBody, async (req: Request, res: Response) => {
    if (requireOwnWindowPost(req, res, deps.ownWindow)) return;
    const sup = deps.getSupervisor();
    const cancelled = sup ? await sup.cancelActiveTurn() : false;
    res.json({ ok: true, cancelled });
  });

  app.options(API_ACP_PERMISSIONS, darkOptions, mw);
  app.get(API_ACP_PERMISSIONS, mw, (req: Request, res: Response) => {
    if (requireOwnWindowRead(req, res, deps.ownWindow)) return;
    const sup = deps.getSupervisor();
    res.json({ pending: sup ? sup.permissions.listPending() : [] });
  });

  app.options(API_ACP_PERMISSIONS_STREAM, darkOptions, mw);
  app.get(API_ACP_PERMISSIONS_STREAM, mw, (req: Request, res: Response) => {
    if (requireOwnWindowRead(req, res, deps.ownWindow, true)) return;
    if (activeSseSubscribers >= MAX_SSE_SUBSCRIBERS) {
      res.status(429).json({ error: "TOO_MANY_STREAMS", message: "Too many permission streams." });
      return;
    }
    activeSseSubscribers += 1;
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();

    const safeWrite = (chunk: string): void => {
      if (res.writableEnded || res.destroyed) return;
      try {
        res.write(chunk);
      } catch {
        // peer closed mid-write; close listener cleans up
      }
    };

    const sup = deps.getSupervisor();
    const writeSnapshot = (pending: unknown) => {
      safeWrite(`event: permissions\ndata: ${JSON.stringify({ pending })}\n\n`);
    };
    writeSnapshot(sup ? sup.permissions.listPending() : []);
    const unsub = sup ? sup.permissions.subscribe((items) => writeSnapshot(items)) : () => {};
    const keepalive = setInterval(() => {
      safeWrite(": ping\n\n");
    }, 25_000);
    keepalive.unref?.();

    let closed = false;
    req.on("close", () => {
      if (closed) return;
      closed = true;
      activeSseSubscribers = Math.max(0, activeSseSubscribers - 1);
      clearInterval(keepalive);
      unsub();
    });
  });

  app.options(API_ACP_PERMISSIONS_DECIDE, darkOptions, mw);
  app.post(API_ACP_PERMISSIONS_DECIDE, mw, largeBody, (req: Request, res: Response) => {
    if (requireOwnWindowPost(req, res, deps.ownWindow)) return;
    const body = (req.body ?? {}) as Partial<AcpPermissionDecisionRequest>;
    if (
      typeof body.requestId !== "string" ||
      body.requestId.length === 0 ||
      (body.outcome !== "selected" && body.outcome !== "cancelled") ||
      (body.outcome === "selected" &&
        (typeof body.optionId !== "string" || body.optionId.length === 0))
    ) {
      res
        .status(400)
        .json({ error: "BAD_REQUEST", message: "Invalid permission decision payload." });
      return;
    }
    const sup = deps.getSupervisor();
    if (!sup) {
      res.status(404).json({ error: "NOT_FOUND", code: "PERMISSION_NOT_FOUND" });
      return;
    }
    const result = sup.decidePermission(body.requestId, body.outcome, body.optionId);
    if (!result.ok) {
      if (result.code === "LICENSE_REQUIRED" && result.refusal) {
        sendAiRefusal(res, result.refusal);
        return;
      }
      const statusCode = result.code === "PERMISSION_NOT_FOUND" ? 404 : 400;
      res.status(statusCode).json({ error: result.code, code: result.code });
      return;
    }
    res.json({ ok: true, requestId: result.requestId });
  });

  app.options(API_ACP_MANAGED_AGENT, darkOptions, mw);
  app.get(API_ACP_MANAGED_AGENT, mw, (req: Request, res: Response) => {
    if (requireOwnWindowRead(req, res, deps.ownWindow)) return;
    res.json({ agent: getManagedAgent() });
  });
  app.post(API_ACP_MANAGED_AGENT, mw, largeBody, async (req: Request, res: Response) => {
    if (requireOwnWindowPost(req, res, deps.ownWindow)) return;
    const body = (req.body ?? {}) as Partial<ManagedAgentRequest>;
    if (body.agent !== "claude" && body.agent !== "opencode") {
      res
        .status(400)
        .json({ error: "BAD_REQUEST", message: "agent must be 'claude' or 'opencode'" });
      return;
    }
    const next = await setManagedAgent(body.agent, baseDir);
    await deps.onManagedAgentSwitched?.(next);
    res.json({ agent: next });
  });

  app.options(API_ACP_SETTINGS, darkOptions, mw);
  app.get(API_ACP_SETTINGS, mw, (req: Request, res: Response) => {
    if (requireOwnWindowRead(req, res, deps.ownWindow)) return;
    res.json(readAcpSettings(baseDir));
  });
  app.post(API_ACP_SETTINGS, mw, largeBody, async (req: Request, res: Response) => {
    if (requireOwnWindowPost(req, res, deps.ownWindow)) return;
    const body = (req.body ?? {}) as AcpSettingsPatch;
    if (body.startMode !== undefined && !VALID_START_MODES.has(body.startMode)) {
      res.status(400).json({ error: "BAD_REQUEST", message: "Invalid startMode." });
      return;
    }
    if (
      body.idleTimeoutMs !== undefined &&
      (typeof body.idleTimeoutMs !== "number" ||
        !Number.isFinite(body.idleTimeoutMs) ||
        body.idleTimeoutMs < 0)
    ) {
      res.status(400).json({ error: "BAD_REQUEST", message: "Invalid idleTimeoutMs." });
      return;
    }
    if (typeof body.workingDirectory === "string" && body.workingDirectory.length > 0) {
      if (resolveRouteCwd(body.workingDirectory) === null) {
        res.status(400).json({
          error: "BAD_REQUEST",
          code: ERROR_CODE_ACP_INVALID_CWD,
          message: "Working directory must be an existing folder inside your home directory.",
        });
        return;
      }
    }
    const updated = await updateAcpSettings(body, baseDir);
    if ("workingDirectory" in body) {
      await deps.getSupervisor()?.notifyWorkingDirectoryChanged(updated.workingDirectory);
    }
    res.json(updated);
  });

  app.options(API_ACP_WORKING_DIRECTORY, darkOptions, mw);
  app.post(API_ACP_WORKING_DIRECTORY, mw, largeBody, async (req: Request, res: Response) => {
    if (requireOwnWindowPost(req, res, deps.ownWindow)) return;
    const body = (req.body ?? {}) as { workingDirectory?: string | null };
    if (body.workingDirectory !== null && typeof body.workingDirectory !== "string") {
      res.status(400).json({ error: "BAD_REQUEST", code: ERROR_CODE_ACP_INVALID_CWD });
      return;
    }
    if (typeof body.workingDirectory === "string" && body.workingDirectory.length > 0) {
      if (resolveRouteCwd(body.workingDirectory) === null) {
        res.status(400).json({
          error: "BAD_REQUEST",
          code: ERROR_CODE_ACP_INVALID_CWD,
          message: "Working directory must be an existing folder inside your home directory.",
        });
        return;
      }
    }
    const updated = await updateAcpSettings(
      { workingDirectory: body.workingDirectory || null },
      baseDir,
    );
    await deps.getSupervisor()?.notifyWorkingDirectoryChanged(updated.workingDirectory);
    res.json({ ok: true, workingDirectory: updated.workingDirectory ?? null });
  });
}
