import { type ChildProcess, spawn } from "node:child_process";

import type {
  AcpConfigOptionSummary,
  AcpErrorCode,
  AcpStatusResponse,
  AcpSupervisorState,
} from "../../shared/acp/contract.js";
import { DEFAULT_MCP_PORT } from "../../shared/constants.js";
import { REAPER_NOT_FOUND_MARKER } from "../../shared/launcher/contract.js";
import { shouldForwardExternally, subscribe, unsubscribe } from "../events/queue.js";
import type { TandemEvent } from "../events/types.js";
import { resolveLauncherReaperPath } from "../launcher/reaper-path.js";
import { childEnv, homeCwd, resolveRouteCwd } from "../launcher/supervisor.js";
import { type AiRefusal, aiRefusal } from "../license/ai-refusal.js";
import {
  appendClaudeChatMessage,
  removeClaudeChatMessage,
  updateClaudeChatMessage,
} from "../mcp/awareness.js";
import { inLocalPeriod, withheldForLocalPeriod } from "../models/local-period.js";
import { resolveAppDataDir } from "../platform.js";
import { type AcpSpawnBind, endAcpSpawn, registerAcpSpawn } from "../sessions/acp-handle-bind.js";
import { acpEnabled } from "./acp-flag.js";
import { markChatClaimedByAcp } from "./acp-period.js";
import { readAcpSettings } from "./acp-settings.js";
import { createOpenCodeAdapter } from "./adapters/opencode.js";
import { finalizeAcpChatReply } from "./chat-stream.js";
import { gracefulStopAcpChild } from "./child-stop.js";
import { getManagedAgent, isAcpManagedAgentSelected } from "./managed-agent.js";
import { createAcpPermissionBroker } from "./permissions.js";
import {
  AcpInitializeResultSchema,
  AcpPromptResultSchema,
  AcpRequestPermissionParamsSchema,
  AcpSessionNewResultSchema,
  AcpSessionUpdateParamsSchema,
  configOptionSummary,
  extractChunkText,
  INITIALIZE_PARAMS,
} from "./protocol.js";
import type { AcpSupervisor, AcpSupervisorOptions } from "./supervisor-types.js";
import {
  AcpRpcError,
  type AcpTransport,
  createAcpTransport,
  JSONRPC_METHOD_NOT_FOUND,
} from "./transport.js";

export type { AcpSupervisor, AcpSupervisorOptions } from "./supervisor-types.js";

/**
 * Managed ACP v1 child supervisor (OpenCode v1, ADR-060).
 *
 * Lifecycle & safety invariants:
 * - Spawns through `tandem-reaper` with `childEnv()` (strips secrets & D5 token).
 * - Home-confined `cwd` via `resolveRouteCwd()` (never bare `resolveSafeCwd()`).
 * - Dedicated ACP owner handle via `acp-handle-bind.ts` (never Claude's singleton).
 * - Subscribes `"internal"` on event queue (D2=B) + explicit `shouldForwardExternally`
 *   (Solo privacy) + `inLocalPeriod()`/`withheldForLocalPeriod()` + `decideRefusal()`
 *   (`aiRefusal`) at spawn, relaunch, prompt, `allow_*` permission decision, streaming
 *   chunks, and licence deactivation.
 * - Non-empty flush streaming (`appendClaudeChatMessage` → `updateClaudeChatMessage`
 *   → `finalizeAcpChatReply`), single-flight FIFO prompt queue, watchdog paused
 *   while permissions are pending, `turnCancelling` guard before `session/cancel`.
 * - Graceful stop: `stdin.end()` → 1.5s → `SIGTERM` → 3.5s → `SIGKILL`.
 */

const HANDSHAKE_TIMEOUT_MS = 15_000;
const TURN_WATCHDOG_MS = 180_000;
const STREAM_FLUSH_MS = 150;
const STDERR_TAIL_LIMIT = 4_096;

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

interface QueuedPrompt {
  text: string;
  replyTo?: string;
  documentId?: string;
  resolve: () => void;
}

function buildRefusalView(r: AiRefusal): NonNullable<AcpStatusResponse["refusal"]> {
  return {
    reason: r.kind,
    message: r.message,
  };
}

export function createAcpSupervisor(opts: AcpSupervisorOptions = {}): AcpSupervisor {
  const adapter = opts.adapter ?? createOpenCodeAdapter();
  const mcpPort = opts.mcpPort ?? DEFAULT_MCP_PORT;
  const appDataDir = opts.appDataDir ?? resolveAppDataDir();
  const getReaperPath = opts.reaperPath ?? resolveLauncherReaperPath;
  const getDecideRefusal = opts.decideRefusal ?? aiRefusal;
  const readSettings = opts.readSettings ?? (() => readAcpSettings(appDataDir));
  const isSelected = opts.isSelected ?? isAcpManagedAgentSelected;
  const watchdogMs = opts.watchdogMs ?? TURN_WATCHDOG_MS;
  const updateChat = opts.updateChat ?? updateClaudeChatMessage;
  const finalizeChat = opts.finalizeChat ?? finalizeAcpChatReply;
  const removeChat = opts.removeChat ?? removeClaudeChatMessage;

  const permissions = createAcpPermissionBroker({ timeoutMs: opts.permissionTimeoutMs });

  let state: AcpSupervisorState = "stopped";
  let agentName: string | undefined;
  let agentVersion: string | undefined;
  let activeSessionId: string | null = null;
  let activeCwd: string | undefined;
  let lastError: AcpErrorCode | undefined;
  let lastErrorDetail: string | undefined;
  let activeRefusal: AiRefusal | null = null;
  let configOptions: AcpConfigOptionSummary[] | undefined;

  let child: ChildProcess | null = null;
  let transport: AcpTransport | null = null;
  let spawnBind: AcpSpawnBind | null = null;
  let spawnEpoch = 0;
  let stderrTail = "";
  let lifecycleChain: Promise<unknown> = Promise.resolve();
  let stopping = false;

  // Turn / streaming state
  const promptQueue: QueuedPrompt[] = [];
  let pumping = false;
  let turnActive = false;
  let turnCancelling = false;
  let turnAccumulatedText = "";
  let turnChatId: string | null = null;
  let turnReplyTo: string | undefined;
  let turnDocumentId: string | undefined;
  let streamFlushTimer: ReturnType<typeof setTimeout> | null = null;
  let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let eventCallback: ((ev: TandemEvent) => void) | null = null;

  const emitStatus = (): void => {
    opts.onStatusChange?.(status());
  };

  const withLifecycleLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = lifecycleChain.then(fn, fn);
    lifecycleChain = run.catch(() => {});
    return run;
  };

  const recordUnlicensed = (refusal: AiRefusal): AcpStatusResponse => {
    activeRefusal = refusal;
    lastError = "unlicensed";
    lastErrorDetail = refusal.message;
    state = "unlicensed";
    emitStatus();
    return status();
  };

  const clearStreamTimer = (): void => {
    if (streamFlushTimer !== null) {
      clearTimeout(streamFlushTimer);
      streamFlushTimer = null;
    }
  };

  const clearWatchdog = (): void => {
    if (watchdogTimer !== null) {
      clearTimeout(watchdogTimer);
      watchdogTimer = null;
    }
  };

  const clearIdleTimer = (): void => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const armWatchdog = (): void => {
    clearWatchdog();
    if (!turnActive || permissions.pendingCount() > 0) return;
    watchdogTimer = setTimeout(() => {
      watchdogTimer = null;
      if (turnActive && permissions.pendingCount() === 0) {
        console.error("[Tandem][ACP] Turn watchdog expired; cancelling turn");
        void cancelActiveTurn();
      }
    }, watchdogMs);
    watchdogTimer.unref?.();
  };

  const scheduleIdleStop = (): void => {
    clearIdleTimer();
    if (state !== "ready" || turnActive || permissions.pendingCount() > 0) return;
    const { idleTimeoutMs } = readSettings();
    if (idleTimeoutMs <= 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (state === "ready" && !turnActive && permissions.pendingCount() === 0) {
        void stop();
      }
    }, idleTimeoutMs);
    idleTimer.unref?.();
  };

  permissions.subscribe(() => {
    // Pause watchdog while any permission card awaits user decision; resume when cleared.
    if (permissions.pendingCount() > 0) clearWatchdog();
    else if (turnActive) armWatchdog();
    emitStatus();
  });

  const status = (): AcpStatusResponse => {
    const settings = readSettings();
    return {
      enabled: acpEnabled(),
      managedAgent: getManagedAgent(),
      agentKind: adapter.kind,
      state,
      ...(agentName ? { agentName } : {}),
      ...(agentVersion ? { agentVersion } : {}),
      ...(activeSessionId ? { sessionId: activeSessionId } : {}),
      ...(activeCwd ? { workingDirectory: activeCwd } : {}),
      startMode: settings.startMode,
      pendingPermissionCount: permissions.pendingCount(),
      ...(lastError ? { lastError } : {}),
      ...(lastErrorDetail ? { lastErrorDetail } : {}),
      ...(activeRefusal ? { refusal: buildRefusalView(activeRefusal) } : {}),
      ...(configOptions ? { configOptions } : {}),
    };
  };

  /** Post the turn's text so far as the agent's reply to the message it answers. */
  const appendTurnChat = (extra: { inProgress?: true } = {}) => {
    const chatOpts = {
      clientAttribution: "opencode" as const,
      ...extra,
      ...(turnReplyTo ? { replyTo: turnReplyTo } : {}),
      ...(turnDocumentId ? { documentId: turnDocumentId } : {}),
    };
    return opts.appendChat
      ? opts.appendChat(turnAccumulatedText, chatOpts)
      : appendClaudeChatMessage(turnAccumulatedText, chatOpts);
  };

  /** Finish the streamed reply, or take it back when the turn said nothing. */
  const settleStreamedChat = (chatId: string): void => {
    if (turnAccumulatedText.trim().length > 0) finalizeChat(chatId, turnAccumulatedText);
    else removeChat(chatId);
  };

  const flushStreamText = (): void => {
    clearStreamTimer();
    if (!turnActive || turnCancelling) return;
    if (turnAccumulatedText.length === 0) return;
    if (getDecideRefusal() !== null) return;
    if (turnChatId === null) {
      const res = appendTurnChat({ inProgress: true });
      if (res.ok) turnChatId = res.id;
      return;
    }
    updateChat(turnChatId, turnAccumulatedText);
  };

  const scheduleStreamFlush = (): void => {
    if (streamFlushTimer !== null) return;
    streamFlushTimer = setTimeout(flushStreamText, STREAM_FLUSH_MS);
    streamFlushTimer.unref?.();
  };

  const handleSessionUpdate = (params: unknown, epoch: number): void => {
    if (epoch !== spawnEpoch) return;
    const parsed = AcpSessionUpdateParamsSchema.safeParse(params);
    if (!parsed.success) return;
    if (activeSessionId !== null && parsed.data.sessionId !== activeSessionId) return;
    const { update } = parsed.data;
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      permissions.noteToolCallUpdate(parsed.data);
      return;
    }
    if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
      configOptions = update.configOptions.map(configOptionSummary);
      emitStatus();
      return;
    }
    if (update.sessionUpdate === "agent_message_chunk") {
      if (!turnActive || turnCancelling) return;
      const chunk = extractChunkText(update);
      if (chunk.length === 0) return;
      turnAccumulatedText += chunk;
      armWatchdog();
      if (turnChatId === null) flushStreamText();
      else scheduleStreamFlush();
    }
  };

  const handleInboundRequest = async (
    method: string,
    params: unknown,
    epoch: number,
  ): Promise<unknown> => {
    if (epoch !== spawnEpoch) {
      throw new AcpRpcError(JSONRPC_METHOD_NOT_FOUND, "Stale spawn epoch");
    }
    if (method === "session/request_permission") {
      const parsed = AcpRequestPermissionParamsSchema.safeParse(params);
      if (!parsed.success) {
        return { outcome: { outcome: "cancelled" } };
      }
      return permissions.requestPermission(parsed.data, activeSessionId);
    }
    // Unsupported ACP client callbacks (`fs/*`, `terminal/*`) per ADR-060.
    throw new AcpRpcError(JSONRPC_METHOD_NOT_FOUND, `Method not supported: ${method}`);
  };

  const cleanupChildState = (
    nextState: AcpSupervisorState,
    err?: { code: AcpErrorCode; detail: string },
  ): void => {
    clearStreamTimer();
    clearWatchdog();
    clearIdleTimer();
    permissions.cancelAll();
    permissions.clearToolCallCache();
    if (transport) {
      transport.close("ACP child stopped");
      transport = null;
    }
    if (spawnBind) {
      endAcpSpawn(spawnBind);
      spawnBind = null;
    }
    child = null;
    activeSessionId = null;
    turnActive = false;
    turnCancelling = false;
    if (turnChatId !== null) {
      settleStreamedChat(turnChatId);
      turnChatId = null;
    }
    turnAccumulatedText = "";
    state = nextState;
    if (err) {
      lastError = err.code;
      lastErrorDetail = err.detail;
    }
    while (promptQueue.length > 0) {
      promptQueue.shift()?.resolve();
    }
    emitStatus();
  };

  const resolveEffectiveCwd = (): string => {
    const configured = readSettings().workingDirectory;
    if (configured) {
      const safe = resolveRouteCwd(configured);
      if (safe) return safe;
    }
    return homeCwd();
  };

  const failStart = (
    nextState: "error" | "unavailable",
    code: AcpErrorCode,
    detail: string | undefined,
  ): AcpStatusResponse => {
    lastError = code;
    lastErrorDetail = detail;
    state = nextState;
    emitStatus();
    return status();
  };

  /** True when the agent must not start; the state then says why. */
  const startRefused = (force: boolean): boolean => {
    if (!acpEnabled()) {
      state = "unavailable";
      return true;
    }
    const refusal = getDecideRefusal();
    if (refusal !== null) {
      recordUnlicensed(refusal);
      return true;
    }
    activeRefusal = null;
    if (!force && (readSettings().startMode === "off" || inLocalPeriod())) {
      state = "stopped";
      emitStatus();
      return true;
    }
    return false;
  };

  /** The reaper command line for the agent, or null once the failure is recorded. */
  const resolveSpawnCommand = () => {
    const launch = adapter.resolveLaunch();
    if (!launch.ok) {
      failStart("unavailable", launch.code, launch.detail);
      return null;
    }
    try {
      const reaperBin = getReaperPath();
      const { command, args, envOverrides } = launch.spec;
      return { reaperBin, args: [String(process.pid), command, ...args], envOverrides };
    } catch (err) {
      failStart(
        "error",
        "reaper-missing",
        err instanceof Error ? err.message : REAPER_NOT_FOUND_MARKER,
      );
      return null;
    }
  };

  const watchChildExit = (proc: ChildProcess, epoch: number): void => {
    proc.on("exit", (code) => {
      if (epoch !== spawnEpoch) return;
      if (stopping) {
        cleanupChildState("stopped");
        return;
      }
      const errCode = adapter.classifyError(stderrTail, code);
      cleanupChildState("error", {
        code: errCode,
        detail: stderrTail.trim().slice(-400) || `ACP agent exited with code ${code ?? "null"}`,
      });
    });

    proc.on("error", (err) => {
      if (epoch !== spawnEpoch) return;
      cleanupChildState("error", { code: "spawn-failed", detail: err.message });
    });
  };

  /** Initialize the agent and open its session; a failure stops the child. */
  const handshake = async (
    tx: AcpTransport,
    bind: AcpSpawnBind,
    cwd: string,
    epoch: number,
  ): Promise<void> => {
    try {
      const initRaw = await tx.request("initialize", INITIALIZE_PARAMS, HANDSHAKE_TIMEOUT_MS);
      if (epoch !== spawnEpoch) return;
      const initRes = AcpInitializeResultSchema.parse(initRaw);
      agentName = initRes.agentInfo?.name ?? adapter.displayName;
      agentVersion = initRes.agentInfo?.version;

      const mcpServers = adapter.buildMcpServers({
        mcpBaseUrl: `http://127.0.0.1:${mcpPort}`,
        acpHandle: bind.handle,
        stdioBridge: opts.stdioBridge?.() ?? null,
      });

      const sessRaw = await tx.request("session/new", { cwd, mcpServers }, HANDSHAKE_TIMEOUT_MS);
      if (epoch !== spawnEpoch) return;
      const sessRes = AcpSessionNewResultSchema.parse(sessRaw);
      activeSessionId = sessRes.sessionId;
      configOptions = sessRes.configOptions?.map(configOptionSummary);
      state = "ready";
      emitStatus();
      scheduleIdleStop();
      void pumpQueue();
    } catch (err) {
      if (epoch !== spawnEpoch) return;
      await stopWithError("handshake-failed", errorText(err));
    }
  };

  const startInternal = async (force = false): Promise<AcpStatusResponse> => {
    if (startRefused(force)) return status();
    if (child !== null && (state === "ready" || state === "busy")) {
      return status();
    }

    const command = resolveSpawnCommand();
    if (command === null) return status();

    const cwd = resolveEffectiveCwd();
    activeCwd = cwd;
    state = "starting";
    lastError = undefined;
    lastErrorDetail = undefined;
    stderrTail = "";
    stopping = false;
    emitStatus();

    const epoch = ++spawnEpoch;
    const bind = registerAcpSpawn({ agentId: adapter.agentRecordId });
    spawnBind = bind;

    let proc: ChildProcess;
    try {
      proc = spawn(command.reaperBin, command.args, {
        cwd,
        env: { ...childEnv(), ...command.envOverrides },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      endAcpSpawn(bind);
      spawnBind = null;
      return failStart("error", "spawn-failed", errorText(err));
    }

    child = proc;
    if (!proc.stdin || !proc.stdout || !proc.stderr) {
      cleanupChildState("error", {
        code: "spawn-failed",
        detail: "ACP child missing stdio pipes",
      });
      return status();
    }

    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_LIMIT);
    });

    const tx = createAcpTransport({
      stdin: proc.stdin,
      stdout: proc.stdout,
      epoch,
      handlers: {
        onNotification: (method, params, ep) => {
          if (method === "session/update") handleSessionUpdate(params, ep);
        },
        onRequest: handleInboundRequest,
        onProtocolOverflow: (bytes, ep) => {
          if (ep !== spawnEpoch) return;
          console.error(`[Tandem][ACP] Protocol line overflow (${bytes} bytes); stopping child`);
          void stopWithError("protocol-error", `ACP stdout line exceeded limit (${bytes} bytes)`);
        },
      },
    });
    transport = tx;

    watchChildExit(proc, epoch);
    await handshake(tx, bind, cwd, epoch);
    return status();
  };

  const abortInFlightHandshake = (): void => {
    spawnEpoch += 1;
    stopping = true;
    permissions.cancelAll();
    if (transport && activeSessionId && turnActive) {
      turnCancelling = true;
      transport.notify("session/cancel", { sessionId: activeSessionId });
    }
    transport?.close("ACP stop requested");
  };

  const stopProcessLocked = async (): Promise<void> => {
    const proc = child;
    const stopEpoch = spawnEpoch;
    if (!proc) {
      cleanupChildState("stopped");
      return;
    }
    stopping = true;
    permissions.cancelAll();
    if (transport && activeSessionId && turnActive) {
      turnCancelling = true;
      transport.notify("session/cancel", { sessionId: activeSessionId });
    }
    transport?.close("ACP stop requested");
    await gracefulStopAcpChild(proc);
    if (stopEpoch === spawnEpoch) cleanupChildState("stopped");
  };

  const stopWithError = async (code: AcpErrorCode, detail: string): Promise<void> => {
    spawnEpoch += 1;
    await stopProcessLocked();
    lastError = code;
    lastErrorDetail = detail;
    state = "error";
    emitStatus();
  };

  const start = (startOpts?: { force?: boolean }): Promise<AcpStatusResponse> =>
    withLifecycleLock(() => startInternal(startOpts?.force === true));

  const stop = (): Promise<void> => {
    abortInFlightHandshake();
    return withLifecycleLock(() => stopProcessLocked());
  };

  const relaunch = (): Promise<AcpStatusResponse> => {
    abortInFlightHandshake();
    return withLifecycleLock(async () => {
      await stopProcessLocked();
      return startInternal(true);
    });
  };

  const cancelActiveTurn = async (): Promise<boolean> => {
    if (!turnActive || !transport || !activeSessionId) return false;
    turnCancelling = true;
    permissions.cancelAll();
    transport.notify("session/cancel", { sessionId: activeSessionId });
    return true;
  };

  /** Post what the turn said and return to `ready`. */
  const finishTurn = (): void => {
    if (turnChatId !== null) {
      settleStreamedChat(turnChatId);
    } else if (
      turnAccumulatedText.trim().length > 0 &&
      !turnCancelling &&
      getDecideRefusal() === null
    ) {
      const res = appendTurnChat();
      if (res.ok) finalizeChat(res.id, turnAccumulatedText);
    }
    turnActive = false;
    turnCancelling = false;
    turnChatId = null;
    turnAccumulatedText = "";
    if (state === "busy") {
      state = "ready";
      emitStatus();
      scheduleIdleStop();
    }
  };

  const runPrompt = async (item: QueuedPrompt): Promise<void> => {
    const refusal = getDecideRefusal();
    if (refusal !== null) {
      recordUnlicensed(refusal);
      return;
    }
    if (child === null || transport === null || activeSessionId === null) {
      await start({ force: true });
    }
    if (!transport || !activeSessionId) return;

    clearIdleTimer();
    turnActive = true;
    turnCancelling = false;
    turnAccumulatedText = "";
    turnChatId = null;
    turnReplyTo = item.replyTo;
    turnDocumentId = item.documentId;
    state = "busy";
    emitStatus();
    armWatchdog();

    const epoch = spawnEpoch;
    try {
      const raw = await transport.request("session/prompt", {
        sessionId: activeSessionId,
        prompt: [{ type: "text", text: item.text }],
      });
      AcpPromptResultSchema.safeParse(raw);
    } catch (err) {
      if (epoch === spawnEpoch && !turnCancelling) {
        console.error("[Tandem][ACP] session/prompt failed:", err);
      }
    } finally {
      clearStreamTimer();
      clearWatchdog();
      if (epoch === spawnEpoch) {
        finishTurn();
      }
    }
  };

  const pumpQueue = async (): Promise<void> => {
    if (pumping || turnActive) return;
    pumping = true;
    try {
      while (promptQueue.length > 0) {
        const next = promptQueue.shift();
        if (!next) break;
        try {
          await runPrompt(next);
        } finally {
          next.resolve();
        }
      }
    } finally {
      pumping = false;
    }
  };

  const enqueuePrompt = (
    text: string,
    promptOpts?: { replyTo?: string; documentId?: string },
  ): Promise<void> => {
    if (!acpEnabled() || inLocalPeriod()) return Promise.resolve();
    const refusal = getDecideRefusal();
    if (refusal !== null) {
      recordUnlicensed(refusal);
      return Promise.resolve();
    }
    if (promptOpts?.replyTo) markChatClaimedByAcp(promptOpts.replyTo);
    return new Promise<void>((resolve) => {
      promptQueue.push({
        text,
        replyTo: promptOpts?.replyTo,
        documentId: promptOpts?.documentId,
        resolve,
      });
      void pumpQueue();
    });
  };

  const attachEvents = (): void => {
    if (eventCallback !== null) return;
    eventCallback = (event: TandemEvent) => {
      if (!acpEnabled() || !isSelected() || inLocalPeriod()) return;
      if (event.type !== "chat:message") return;
      // Solo & local-period privacy gates (explicit under ADR-060 D2=B "internal" sub).
      if (!shouldForwardExternally(event) || withheldForLocalPeriod(event)) return;
      const { messageId, text } = event.payload;
      if (typeof text !== "string" || text.length === 0) return;
      if (readSettings().startMode === "off") return;
      void enqueuePrompt(text, {
        replyTo: messageId,
        documentId: event.documentId,
      });
    };
    // ADR-060 D2=B: subscribe "internal" so ACP never masks `subscribers === 0`!
    subscribe(eventCallback, "internal");
  };

  const detachEvents = (): void => {
    if (eventCallback === null) return;
    unsubscribe(eventCallback);
    eventCallback = null;
  };

  const notifyWorkingDirectoryChanged = async (cwd: string | undefined): Promise<void> => {
    const effective = cwd ? (resolveRouteCwd(cwd) ?? homeCwd()) : homeCwd();
    if (child !== null && effective !== activeCwd) {
      await relaunch();
    } else {
      activeCwd = effective;
      emitStatus();
    }
  };

  const onLicenseDeactivated = (): Promise<void> => {
    abortInFlightHandshake();
    return withLifecycleLock(async () => {
      const refusal = getDecideRefusal();
      await stopProcessLocked();
      if (refusal !== null) recordUnlicensed(refusal);
    });
  };

  const onLicenseActivated = (): void => {
    if (getDecideRefusal() === null && state === "unlicensed") {
      activeRefusal = null;
      lastError = undefined;
      lastErrorDetail = undefined;
      state = "stopped";
      emitStatus();
    }
  };

  const decidePermission = (
    requestId: string,
    outcome: "selected" | "cancelled",
    optionId?: string,
  ): { ok: true; requestId: string } | { ok: false; code: string; refusal?: AiRefusal } => {
    if (outcome === "selected" && optionId) {
      const kind = permissions.getOptionKind(requestId, optionId);
      if (kind === "allow_once") {
        const refusal = getDecideRefusal();
        if (refusal !== null) {
          activeRefusal = refusal;
          return { ok: false, code: "LICENSE_REQUIRED", refusal };
        }
      }
    }
    const res = permissions.decide(requestId, outcome, optionId);
    if (!res.ok) return { ok: false, code: res.code };
    return res;
  };

  return {
    permissions,
    status,
    start,
    stop,
    relaunch,
    cancelActiveTurn,
    enqueuePrompt,
    notifyWorkingDirectoryChanged,
    onLicenseDeactivated,
    onLicenseActivated,
    attachEvents,
    detachEvents,
    decidePermission,
  };
}
