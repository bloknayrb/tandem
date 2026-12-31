import type { Express, Request, Response } from "express";

import {
  ACP_AGENT_NAMES,
  type AcpPermissionDecisionRequest,
  type AcpPermissionsListResponse,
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
  ERROR_CODE_ACP_DISABLED,
  ERROR_CODE_ACP_NOT_SELECTED,
  ERROR_CODE_ACP_STOP_FAILED,
  type ManagedAgentKind,
  type ManagedAgentRequest,
  managedAgentName,
} from "../../shared/acp/contract.js";
import { isLoopback } from "../auth/middleware.js";
import { assertLoopbackForMutation } from "../integrations/api-routes.js";
import { aiRefusal, sendAiRefusal } from "../license/ai-refusal.js";
import { smallBody } from "../mcp/body-parsers.js";
import type { Handler } from "../mcp/routes/_shared.js";
import { mayReadOwnWindowSetting, type OwnWindowPolicy } from "../models/own-window.js";
import { acpEnabled } from "./acp-flag.js";
import type { AcpSettingsStore } from "./acp-settings.js";
import type { AgentSwitchResult } from "./agent-switch.js";
import { acpOwnWindowGate, refuseAcpNotOwnWindow, verifyDesktopAcpToken } from "./desktop-token.js";
import { getManagedAgent, isManagedAgentAvailable, selectedAcpAgent } from "./managed-agent.js";
import type { AcpStartResult, AcpSupervisor } from "./supervisor.js";

/**
 * HTTP API routes for managed ACP agents (OpenCode and Codex, ADR-060).
 *
 * Security gates:
 * - Every route answers `404` while `acpEnabled()` is false (ship dark).
 * - ALL mutating routes AND `GET /api/acp/permissions` AND
 *   `GET /api/acp/permissions/stream` enforce:
 *     1. loopback peer (`isLoopback` / `assertLoopbackForMutation`),
 *     2. Tandem's own window (`ownWindow`), AND
 *     3. D5 desktop shared-secret launch header on Tauri sidecars.
 * - `GET /api/acp/status` gives the error's detail, which may name a folder,
 *   only to Tandem's own window.
 */

export interface AcpRoutesDeps {
  getSupervisor: () => AcpSupervisor | null;
  settings: () => AcpSettingsStore;
  ownWindow: OwnWindowPolicy;
  switchAgent: (next: ManagedAgentKind) => Promise<AgentSwitchResult>;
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
    refuseAcpNotOwnWindow(res);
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
    refuseAcpNotOwnWindow(res);
    return true;
  }
  if (
    !mayReadOwnWindowSetting(ownWindow, req) ||
    !verifyDesktopAcpToken(req, { allowQueryParam: allowQueryToken })
  ) {
    refuseAcpNotOwnWindow(res);
    return true;
  }
  return false;
}

function isOwnWindow(req: Request, ownWindow: OwnWindowPolicy): boolean {
  return (
    isLoopback(req.socket.remoteAddress) &&
    mayReadOwnWindowSetting(ownWindow, req) &&
    verifyDesktopAcpToken(req)
  );
}

/** Answer a Start: what happens next is in the status, not here. */
function sendStartResult(res: Response, result: AcpStartResult, status: AcpStatusResponse): void {
  if (result.ok) {
    res.json(status);
    return;
  }
  if (result.reason === "refused") {
    sendAiRefusal(res, result.refusal);
    return;
  }
  const name = ACP_AGENT_NAMES[status.agentKind];
  const why: Partial<Record<typeof result.gate, string>> = {
    "not-selected": "This is not the agent Tandem runs. Choose it in Settings first.",
    walkthrough: `${name} can start once you finish setting up Tandem.`,
  };
  res.status(409).json({
    error: "CONFLICT",
    code: ERROR_CODE_ACP_NOT_SELECTED,
    message: why[result.gate] ?? `${name} cannot start now (${result.gate}).`,
  });
}

const MAX_SSE_SUBSCRIBERS = 16;
const NO_CARDS: AcpPermissionsListResponse = { pending: [], waiting: 0 };
const VALID_START_MODES = new Set(["auto", "on-click", "off"]);

/** A decision, or null for a malformed one. No option means Deny. */
function readDecision(
  raw: unknown,
): Pick<AcpPermissionDecisionRequest, "requestId" | "optionId" | "digest"> | null {
  const { requestId, outcome, optionId, digest } = (raw ??
    {}) as Partial<AcpPermissionDecisionRequest>;
  if (typeof requestId !== "string" || requestId === "") return null;
  if (outcome === "cancelled") return { requestId };
  if (outcome !== "selected" || typeof optionId !== "string" || optionId === "") return null;
  return { requestId, optionId, ...(typeof digest === "string" ? { digest } : {}) };
}

export function registerAcpRoutes(app: Express, mw: Handler, deps: AcpRoutesDeps): void {
  let activeSseSubscribers = 0;
  // Ahead of the parser on every POST here, so a refused request's body is never
  // read. It passes while the feature is dark, so a dark build answers 404; the
  // handlers' `requireOwnWindowPost` decides again.
  const gate = acpOwnWindowGate(deps.ownWindow);

  app.options(API_ACP_STATUS, mw);
  app.get(API_ACP_STATUS, mw, (req: Request, res: Response) => {
    if (!acpEnabled()) {
      sendDisabled(res);
      return;
    }
    const sup = deps.getSupervisor();
    const { lastErrorDetail, ...status }: AcpStatusResponse = sup?.status() ?? {
      enabled: true,
      managedAgent: getManagedAgent(),
      agentKind: selectedAcpAgent() ?? "opencode",
      state: "stopped",
      startMode: deps.settings().read().startMode,
      pendingPermissionCount: 0,
    };
    const detailed = lastErrorDetail && isOwnWindow(req, deps.ownWindow);
    res.json(detailed ? { ...status, lastErrorDetail } : status);
  });

  app.options(API_ACP_START, mw);
  app.post(API_ACP_START, mw, gate, smallBody, async (req: Request, res: Response) => {
    if (requireOwnWindowPost(req, res, deps.ownWindow)) return;
    const sup = deps.getSupervisor();
    if (!sup) {
      res.status(503).json({ error: "UNAVAILABLE", message: "ACP supervisor is not initialized." });
      return;
    }
    const refusal = aiRefusal();
    if (refusal) {
      sendAiRefusal(res, refusal);
      return;
    }
    sendStartResult(res, await sup.start(), sup.status());
  });

  app.options(API_ACP_STOP, mw);
  app.post(API_ACP_STOP, mw, gate, smallBody, async (req: Request, res: Response) => {
    if (requireOwnWindowPost(req, res, deps.ownWindow)) return;
    const sup = deps.getSupervisor();
    if (sup) await sup.stop();
    res.json({ ok: true });
  });

  app.options(API_ACP_RELAUNCH, mw);
  app.post(API_ACP_RELAUNCH, mw, gate, smallBody, async (req: Request, res: Response) => {
    if (requireOwnWindowPost(req, res, deps.ownWindow)) return;
    const sup = deps.getSupervisor();
    if (!sup) {
      res.status(503).json({ error: "UNAVAILABLE", message: "ACP supervisor is not initialized." });
      return;
    }
    const refusal = aiRefusal();
    if (refusal) {
      sendAiRefusal(res, refusal);
      return;
    }
    sendStartResult(res, await sup.relaunch(), sup.status());
  });

  app.options(API_ACP_CANCEL, mw);
  app.post(API_ACP_CANCEL, mw, gate, smallBody, (req: Request, res: Response) => {
    if (requireOwnWindowPost(req, res, deps.ownWindow)) return;
    res.json({ ok: true, cancelled: deps.getSupervisor()?.cancel() ?? false });
  });

  app.options(API_ACP_PERMISSIONS, mw);
  app.get(API_ACP_PERMISSIONS, mw, (req: Request, res: Response) => {
    if (requireOwnWindowRead(req, res, deps.ownWindow)) return;
    res.json(deps.getSupervisor()?.permissions.list() ?? NO_CARDS);
  });

  app.options(API_ACP_PERMISSIONS_STREAM, mw);
  app.get(API_ACP_PERMISSIONS_STREAM, mw, (req: Request, res: Response) => {
    if (requireOwnWindowRead(req, res, deps.ownWindow, true)) return;
    const sup = deps.getSupervisor();
    if (!sup) {
      // Tandem is still starting. An ended stream is opened again by the
      // browser; an open one would never hear of a card, and an error status
      // would make it give up for good.
      res.setHeader("Content-Type", "text/event-stream");
      res.end();
      return;
    }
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

    const writeSnapshot = (): void => {
      safeWrite(`event: permissions\ndata: ${JSON.stringify(sup.permissions.list())}\n\n`);
    };
    writeSnapshot();
    const unsub = sup.permissions.subscribe(writeSnapshot);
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

  app.options(API_ACP_PERMISSIONS_DECIDE, mw);
  app.post(API_ACP_PERMISSIONS_DECIDE, mw, gate, smallBody, (req: Request, res: Response) => {
    if (requireOwnWindowPost(req, res, deps.ownWindow)) return;
    const decision = readDecision(req.body);
    if (!decision) {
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
    const { permissions } = sup;
    const { requestId, optionId, digest } = decision;
    const kind = optionId === undefined ? undefined : permissions.optionKind(requestId, optionId);
    // Any chosen option that is not one of the card's refusals goes the Allow
    // way, which checks it: an unknown one is an error, not a silent "no".
    const allowing = optionId !== undefined && !kind?.startsWith("reject");
    const refusal = allowing ? aiRefusal() : null;
    if (refusal) {
      sendAiRefusal(res, refusal);
      return;
    }
    const result = allowing
      ? permissions.allow(requestId, optionId, digest)
      : permissions.deny(requestId);
    if (!result.ok) {
      const statusCode = result.code === "PERMISSION_NOT_FOUND" ? 404 : 400;
      res.status(statusCode).json({ error: result.code, code: result.code });
      return;
    }
    res.json({ ok: true, requestId: result.requestId });
  });

  app.options(API_ACP_MANAGED_AGENT, mw);
  app.get(API_ACP_MANAGED_AGENT, mw, (req: Request, res: Response) => {
    if (requireOwnWindowRead(req, res, deps.ownWindow)) return;
    res.json({ agent: getManagedAgent() });
  });
  app.post(API_ACP_MANAGED_AGENT, mw, gate, smallBody, async (req: Request, res: Response) => {
    if (requireOwnWindowPost(req, res, deps.ownWindow)) return;
    const body = (req.body ?? {}) as Partial<ManagedAgentRequest>;
    if (!isManagedAgentAvailable(body.agent)) {
      res
        .status(400)
        .json({ error: "BAD_REQUEST", message: "agent must be one this Tandem can run" });
      return;
    }
    const result = await deps.switchAgent(body.agent);
    if (!result.ok) {
      const name = managedAgentName(result.stillRunning);
      res.status(409).json({
        error: "CONFLICT",
        code: ERROR_CODE_ACP_STOP_FAILED,
        message: `${name} did not close, so Tandem did not switch. End it in your system's task manager, then try again.`,
      });
      return;
    }
    res.json({ agent: getManagedAgent() });
  });

  app.options(API_ACP_SETTINGS, mw);
  app.get(API_ACP_SETTINGS, mw, (req: Request, res: Response) => {
    if (requireOwnWindowRead(req, res, deps.ownWindow)) return;
    res.json(deps.settings().read());
  });
  app.post(API_ACP_SETTINGS, mw, gate, smallBody, async (req: Request, res: Response) => {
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
    const settings = deps.settings();
    const before = settings.read().startMode;
    const updated = await settings.update(body);
    if (updated.startMode !== before) await deps.getSupervisor()?.startModeChanged();
    res.json(updated);
  });
}
