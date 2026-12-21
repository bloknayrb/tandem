import type { Express, Request } from "express";

import { TANDEM_ACP_HANDLE_HEADER } from "../../shared/acp/contract.js";
import type { Handler } from "../mcp/routes/_shared.js";
import type { OwnWindowPolicy } from "../models/own-window.js";
import { resolveAppDataDir } from "../platform.js";
import {
  type AcpBindCandidate,
  type AcpConfirmedOwner,
  confirmAcpBind,
  judgeAcpBind,
  noteAcpBoundTransportRemoved,
} from "../sessions/acp-handle-bind.js";
import { acpEnabled } from "./acp-flag.js";
import { registerAcpRoutes } from "./api-routes.js";
import { isAcpManagedAgentSelected, primeManagedAgent } from "./managed-agent.js";
import { type AcpSupervisor, createAcpSupervisor } from "./supervisor.js";

/**
 * Server-lifecycle wiring for managed ACP agents (ADR-060).
 *
 * Keeps `src/server/index.ts`, `src/server/mcp/server.ts`, and
 * `src/server/mcp/routes/license.ts` under their file-size ceilings by holding
 * the singleton ACP supervisor instance and all route/bind/shutdown hooks here.
 */

let acpSupervisor: AcpSupervisor | null = null;
let onSwitchCallback: ((agent: "claude" | "opencode") => Promise<void> | void) | undefined;
let stopClaudeCallback: (() => Promise<void> | undefined) | undefined;

export function getAcpSupervisor(): AcpSupervisor | null {
  return acpSupervisor;
}

export function isAcpHeldForClaudeLauncher(): boolean {
  return acpEnabled() && isAcpManagedAgentSelected();
}

export function initAcpServer(opts: {
  mcpPort: number;
  appDataDir?: string;
  stopClaudeLauncher?: () => Promise<void> | undefined;
  onManagedAgentSwitched?: (agent: "claude" | "opencode") => Promise<void> | void;
}): AcpSupervisor | null {
  if (!acpEnabled()) return null;
  const appDataDir = opts.appDataDir ?? resolveAppDataDir();
  primeManagedAgent(appDataDir);
  stopClaudeCallback = opts.stopClaudeLauncher;
  onSwitchCallback = opts.onManagedAgentSwitched;
  acpSupervisor = createAcpSupervisor({
    mcpPort: opts.mcpPort,
    appDataDir,
  });
  acpSupervisor.attachEvents();
  if (isAcpManagedAgentSelected() && acpSupervisor.status().startMode === "auto") {
    void acpSupervisor.start();
  }
  return acpSupervisor;
}

export async function stopAcpServerForShutdown(): Promise<void> {
  if (!acpSupervisor) return;
  const sup = acpSupervisor;
  sup.detachEvents();
  try {
    await sup.stop();
  } catch (err) {
    console.error("[Tandem][ACP] Shutdown stop failed:", err);
  }
}

export function onAcpLicenseActivated(): void {
  acpSupervisor?.onLicenseActivated();
}

export async function onAcpLicenseDeactivated(): Promise<void> {
  if (!acpSupervisor) return;
  try {
    await acpSupervisor.onLicenseDeactivated();
  } catch (err) {
    console.error("[Tandem][ACP] License deactivation stop failed:", err);
  }
}

export function mountAcpApiRoutes(
  app: Express,
  largeBody: Handler,
  mw: Handler,
  ownWindow: OwnWindowPolicy,
): void {
  registerAcpRoutes(app, largeBody, mw, {
    getSupervisor: () => acpSupervisor,
    ownWindow,
    onManagedAgentSwitched: async (agent) => {
      if (agent === "claude") {
        await acpSupervisor?.stop();
      } else if (agent === "opencode") {
        await stopClaudeCallback?.();
        if (acpSupervisor?.status().startMode === "auto") void acpSupervisor.start();
      }
      await onSwitchCallback?.(agent);
    },
  });
}

/** Read and judge `X-Tandem-Acp-Handle` on `/mcp` `initialize`. */
export function judgeAcpBindFromRequest(req: Request): AcpBindCandidate | null {
  if (!acpEnabled()) return null;
  const raw = req.headers[TANDEM_ACP_HANDLE_HEADER];
  const header = typeof raw === "string" ? raw : undefined;
  return judgeAcpBind(header);
}

/** Confirm an ACP bind candidate once the MCP session is registered. */
export function confirmAcpTransportBind(
  candidate: AcpBindCandidate | null | undefined,
  mcpSessionId: string,
): AcpConfirmedOwner | null {
  if (!candidate) return null;
  return confirmAcpBind(candidate, mcpSessionId);
}

export function noteAcpTransportClosed(mcpSessionId: string): void {
  noteAcpBoundTransportRemoved(mcpSessionId);
}
