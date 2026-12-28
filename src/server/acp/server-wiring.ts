import type { Express, Request } from "express";

import { type AcpAgentKind, TANDEM_ACP_HANDLE_HEADER } from "../../shared/acp/contract.js";
import { isStoreReadOnly } from "../annotations/store.js";
import { childEnv } from "../launcher/child-env.js";
import { resolveLauncherReaperPath } from "../launcher/reaper-path.js";
import type { Supervisor } from "../launcher/supervisor-types.js";
import { aiRefusal } from "../license/ai-refusal.js";
import type { Handler } from "../mcp/routes/_shared.js";
import type { McpSessionEntry } from "../mcp/transport-registry.js";
import { inLocalPeriod, subscribeLocalPeriod } from "../models/local-period.js";
import type { OwnWindowPolicy } from "../models/own-window.js";
import { reOweTandemWork } from "../ownership/changes.js";
import { noteTandemRunStart, tandemWorkWaiting } from "../ownership/published.js";
import { getDocOwner } from "../ownership/start-or-wake.js";
import { ownershipEnabled } from "../ownership-flag.js";
import { resolveAppDataDir } from "../platform.js";
import {
  type AcpBindCandidate,
  confirmAcpBind,
  judgeAcpBind,
  noteAcpBoundTransportRemoved,
  setAcpConnectionCloser,
} from "../sessions/acp-handle-bind.js";
import { refuseAcpRequest } from "../sessions/acp-tool-gate.js";
import { isShuttingDown } from "../shutdown-state.js";
import { acpEnabled } from "./acp-flag.js";
import { type AcpSettingsStore, createAcpSettingsStore } from "./acp-settings.js";
import { createCodexAdapter } from "./adapters/codex.js";
import { createOpenCodeAdapter } from "./adapters/opencode.js";
import type { AcpAgentAdapter } from "./adapters/types.js";
import {
  connectAcp,
  connectClaude,
  installAgentSeam,
  noteAcpChanged,
  replayWaitingWork,
} from "./agent-seam.js";
import { claudeHold, switchManagedAgent } from "./agent-switch.js";
import { registerAcpRoutes } from "./api-routes.js";
import {
  isAcpManagedAgentSelected,
  isAgentSwitching,
  primeManagedAgent,
  selectedAcpAgent,
} from "./managed-agent.js";
import { pushAcpNotice } from "./notices.js";
import { type AcpSupervisor, createAcpSupervisor } from "./supervisor.js";
import { tandemWorkUnanswered } from "./unanswered.js";

/**
 * The managed agent's wiring into the server (ADR-060). It lives here so
 * `index.ts`, `mcp/server.ts` and `mcp/routes/license.ts` stay under their
 * line ceilings and hold no ACP state of their own.
 */

let supervisor: AcpSupervisor | null = null;
let claude: Supervisor | null = null;
let settings: AcpSettingsStore | null = null;
let deferred = false;
let unsubscribeLocalPeriod: (() => void) | null = null;

/** The agent the routes and the engine speak of; OpenCode while Claude is chosen. */
const agentNow = (): AcpAgentKind => selectedAcpAgent() ?? "opencode";

function settingsStore(): AcpSettingsStore {
  settings ??= createAcpSettingsStore(agentNow);
  return settings;
}

export interface AcpServerOptions {
  /** What the MCP listener bound, or null before it has. */
  mcpAddress: () => { address: string; port: number } | null;
  /** Whether an AI app is connected that Tandem did not start itself. */
  otherAiLive: (isOwnClaude: (claudeSessionId: string) => boolean) => boolean;
  walkthroughPending: () => boolean;
  /** `TANDEM_DISABLE_LAUNCHER`. */
  launcherDisabled: boolean;
  /** A hidden start at login: wait until the user opens the window. */
  deferred: boolean;
}

function initAcpServer(opts: AcpServerOptions): void {
  if (!acpEnabled()) return;
  const appDataDir = resolveAppDataDir();
  // The window may have been opened, and Claude's launcher with it, already.
  deferred = opts.deferred && claude === null;
  const adapters: Record<AcpAgentKind, AcpAgentAdapter> = {
    opencode: createOpenCodeAdapter(),
    codex: createCodexAdapter(),
  };
  supervisor = createAcpSupervisor({
    adapter: () => adapters[agentNow()],
    appDataDir,
    settings: settingsStore(),
    mcpAddress: opts.mcpAddress,
    reaperPath: resolveLauncherReaperPath,
    baseEnv: childEnv,
    gates: {
      featureOn: acpEnabled,
      shuttingDown: isShuttingDown,
      selected: () => isAcpManagedAgentSelected() && !isAgentSwitching(),
      launcherDisabled: () => opts.launcherDisabled,
      ownershipOn: ownershipEnabled,
      storeReadOnly: isStoreReadOnly,
      deferred: () => deferred,
      walkthroughPending: opts.walkthroughPending,
      localModelAnswers: inLocalPeriod,
      refusal: aiRefusal,
    },
    // A Claude stopped by the switch to this agent still looks live for a minute.
    otherAiLive: () => opts.otherAiLive((id) => claude?.isOwnChildSession?.(id) === true),
    workWaiting: tandemWorkWaiting,
    unanswered: tandemWorkUnanswered,
    reOwe: reOweTandemWork,
    ownerOf: (documentId) => getDocOwner(documentId)?.ownerId,
    notify: pushAcpNotice,
    onRunStart: noteTandemRunStart,
    onChange: noteAcpChanged,
  });
  connectAcp(supervisor);
  supervisor.attachEvents();
  unsubscribeLocalPeriod = subscribeLocalPeriod(({ to }) => {
    if (to === "local") void closeGate("while a local model answers");
    else supervisor?.gateOpened();
  });
  supervisor.gateOpened();
  if (isAcpManagedAgentSelected()) replayWaitingWork();
}

/** Claude's launcher exists. It is created late when the start was deferred
 *  until the user opened the window, which is what the other agent waits for. */
function connectClaudeLauncher(launcher: Supervisor): void {
  claude = launcher;
  connectClaude(launcher);
  if (!deferred) return;
  deferred = false;
  supervisor?.gateOpened();
}

async function stopAcpServerForShutdown(): Promise<void> {
  unsubscribeLocalPeriod?.();
  unsubscribeLocalPeriod = null;
  supervisor?.detachEvents();
  await closeGate("at shutdown");
}

/** Never throws: what closed the gate has already happened. */
async function closeGate(when: string): Promise<void> {
  try {
    await supervisor?.gateClosed();
  } catch (err) {
    console.error(`[Tandem][ACP] stopping the agent ${when} failed:`, err);
  }
}

/** For `src/server/index.ts`. */
export const acpServer = {
  installAgentSeam,
  claudeHold,
  prime: () => void primeManagedAgent(),
  connectClaudeLauncher,
  init: initAcpServer,
  stopForShutdown: stopAcpServerForShutdown,
};

export function onAcpLicenseActivated(): void {
  supervisor?.gateOpened();
}

export async function onAcpLicenseDeactivated(): Promise<void> {
  await closeGate("after the licence was removed");
}

/** The setup walkthrough is the last thing a first start waits for. */
export async function thenWakeAcp<T>(confirmed: Promise<T>): Promise<T> {
  const result = await confirmed;
  supervisor?.gateOpened();
  return result;
}

export function mountAcpApiRoutes(
  app: Express,
  mw: Handler,
  ownWindow: OwnWindowPolicy,
  registry: { close(mcpSessionId: string): Promise<unknown> },
): void {
  setAcpConnectionCloser((mcpSessionId) => void registry.close(mcpSessionId));
  registerAcpRoutes(app, mw, {
    getSupervisor: () => supervisor,
    settings: settingsStore,
    ownWindow,
    switchAgent: (next) =>
      switchManagedAgent(next, {
        baseDir: resolveAppDataDir(),
        acp: () => supervisor,
        claudeWouldNotStop: () => claude?.status().lastError === "stop-failed",
      }),
  });
}

/** Judge an `initialize`'s handle: null without one, and "refused" for one
 *  that is not the current run's, which must never pass as an ordinary app. */
export function judgeAcpBindFromRequest(req: Request): AcpBindCandidate | "refused" | null {
  const handle = req.headers[TANDEM_ACP_HANDLE_HEADER];
  if (!acpEnabled() || handle === undefined) return null;
  return judgeAcpBind(typeof handle === "string" ? handle : undefined) ?? "refused";
}

/** Bind a registered connection to the agent's run. True puts it on the
 *  `tandem` record, which the caller does in the same synchronous run. */
export function confirmAcpTransportBind(
  candidate: AcpBindCandidate | null | undefined,
  entry: McpSessionEntry | undefined,
): boolean {
  if (!candidate || !entry) return false;
  // Marked even when the run ended meanwhile: every call on it is then refused.
  entry.acpSpawn = candidate.serial;
  return confirmAcpBind(candidate, entry.sessionId);
}

export function noteAcpTransportClosed(mcpSessionId: string): void {
  noteAcpBoundTransportRemoved(mcpSessionId);
}

/** The answer to a request the managed agent may not make, or null. */
export function refuseManagedAgentCall(
  entry: Pick<McpSessionEntry, "acpSpawn"> | undefined,
  body: unknown,
): object | null {
  return entry?.acpSpawn === undefined ? null : refuseAcpRequest(entry.acpSpawn, body);
}
