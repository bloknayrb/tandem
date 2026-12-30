import type {
  AcpAgentKind,
  AcpErrorCode,
  AcpStartMode,
  AcpStatusResponse,
  AcpSupervisorState,
} from "../../shared/acp/contract.js";
import { isStartWorthy, isWakeWorthy } from "../../shared/events/wake-scope.js";
import { subscribe, unsubscribe, wasForwardedExternally } from "../events/queue.js";
import type { TandemEvent } from "../events/types.js";
import type { AiRefusal } from "../license/ai-refusal.js";
import type { LauncherFacts } from "../ownership/decision-types.js";
import { TANDEM_OWNER_ID } from "../ownership/types.js";
import { dropAcpTickets } from "../sessions/acp-tool-gate.js";
import { acpEnabled } from "./acp-flag.js";
import type { AcpSettingsStore } from "./acp-settings.js";
import type { AcpAgentAdapter } from "./adapters/types.js";
import { type AcpProcessDeps, type AcpRun, createAcpProcess } from "./agent-process.js";
import { ranForeignTool } from "./call-book.js";
import { type AcpGate, type AcpGateDeps, closedGate } from "./gates.js";
import { getManagedAgent } from "./managed-agent.js";
import { type AcpPermissionBroker, CANCELLED, createAcpPermissionBroker } from "./permissions.js";
import { AcpRequestPermissionParamsSchema } from "./protocol.js";
import { AcpRpcError, JSONRPC_METHOD_NOT_FOUND } from "./transport.js";
import {
  type AcpTurn,
  type AcpTurnResult,
  type AcpTurnTimings,
  isProviderRefusal,
  startAcpTurn,
} from "./turns.js";
import { type AcpNotice, type AcpWake, createAcpWaker } from "./wake.js";

/**
 * The managed agent (ADR-060): Tandem's own agent when the user picked
 * OpenCode, in every respect what the launcher's supervisor is for Claude.
 *
 * It holds no rules of its own beyond how its parts meet: the process
 * (`agent-process.ts`), one turn (`turns.ts`), when to run and prompt
 * (`wake.ts`), whether it may at all (`gates.ts`), and the cards
 * (`permissions.ts`).
 */

export interface AcpSupervisorDeps
  extends Pick<
    AcpProcessDeps,
    "appDataDir" | "mcpAddress" | "reaperPath" | "baseEnv" | "bindTimeoutMs" | "stopTimings"
  > {
  adapter: () => AcpAgentAdapter;
  settings: AcpSettingsStore;
  gates: AcpGateDeps;
  otherAiLive: () => boolean;
  workWaiting: () => boolean;
  unanswered: () => boolean;
  reOwe: () => void;
  ownerOf: (documentId: string) => string | undefined;
  /** `agent`: the one it is about, whichever is chosen by now. */
  notify: (notice: AcpNotice, agent: AcpAgentKind) => void;
  /** The run bound; called once per run, after presence was announced. */
  onRunStart: () => void;
  /** Presence, the launcher facts or the status may have changed. */
  onChange: () => void;
  turnTimings?: AcpTurnTimings;
  permissionTimeoutMs?: number;
  retryMs?: number;
}

export type AcpStartResult =
  | { ok: true }
  | { ok: false; reason: "refused"; refusal: AiRefusal }
  | { ok: false; reason: "closed"; gate: AcpGate };

export interface AcpSupervisor {
  readonly permissions: AcpPermissionBroker;
  status(): AcpStatusResponse;
  /** The user's Start. While Off it also saves `on-click`, as Claude's does. */
  start(): Promise<AcpStartResult>;
  /** The user's Stop. */
  stop(): Promise<boolean>;
  relaunch(): Promise<AcpStartResult>;
  /** The user's cancel: end the turn, keep the agent. */
  cancel(): boolean;
  /** The start mode was saved. */
  startModeChanged(): Promise<void>;
  /** Something that kept the agent from running may have gone. */
  gateOpened(): void;
  /** Something that keeps the agent from running may have come. */
  gateClosed(): Promise<void>;
  /** The agent is no longer the chosen one. False when it would not exit. */
  release(): Promise<boolean>;
  wake(wake: AcpWake): void;
  isPresent(): boolean;
  launcherFacts(): LauncherFacts;
  attachEvents(): void;
  detachEvents(): void;
}

/** What a wake is for an event of the queue, or null for none. */
function wakeForEvent(
  event: TandemEvent,
  deps: Pick<AcpSupervisorDeps, "workWaiting" | "ownerOf">,
): AcpWake | null {
  // Solo, the licence and the local period have had their say here.
  if (!isWakeWorthy(event) || !wasForwardedExternally(event)) return null;
  if (event.type === "annotation:accepted" || event.type === "annotation:dismissed") {
    const owner = event.documentId && deps.ownerOf(event.documentId);
    return owner === TANDEM_OWNER_ID ? { news: true } : null;
  }
  // A follow-up in a thread another session answered is not for this agent.
  if (!isStartWorthy(event)) return { work: true };
  const elsewhere =
    event.type === "annotation:reply" &&
    event.payload.parentAuthor !== "claude" &&
    !deps.workWaiting();
  return !elsewhere ? { direct: true, work: true } : { work: true };
}

export function createAcpSupervisor(deps: AcpSupervisorDeps): AcpSupervisor {
  const { settings } = deps;
  const gate = (): AcpGate | null => closedGate(deps.gates);
  const startMode = (): AcpStartMode => settings.read().startMode;

  /** The latest run connected back, so it can be counted on (see `isPresent`). */
  let lastRunBound = false;
  let turn: AcpTurn | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;

  const permissions = createAcpPermissionBroker({ timeoutMs: deps.permissionTimeoutMs });
  permissions.subscribe(() => {
    turn?.setPaused(permissions.count() > 0);
  });

  const agent = createAcpProcess({
    adapter: deps.adapter,
    appDataDir: deps.appDataDir,
    mcpAddress: deps.mcpAddress,
    reaperPath: deps.reaperPath,
    baseEnv: deps.baseEnv,
    bindTimeoutMs: deps.bindTimeoutMs,
    stopTimings: deps.stopTimings,
    mayStart: () => gate() === null,
    onBound: () => {
      lastRunBound = true;
      waker.within(() => {
        deps.onChange();
        deps.onRunStart();
      });
    },
    onUpdate: ({ update }, run) => {
      if (run !== agent.current()) return;
      const news = run.calls.note(update);
      if (news && ranForeignTool(news)) {
        waker.condemn({ code: "policy-not-applied" });
        endTurn("gate");
        void agent.stop();
        return;
      }
      if (news) permissions.noteToolCall(news);
      turn?.noteUpdate(update, news);
    },
    onUnbound: () => {
      // A licence that ran out shows itself this way. Otherwise the agent has
      // lost its tools, and the next message gets one that has them.
      if (gate() !== null) void halt("gate");
      else void agent.stop().then(deps.onChange);
    },
    onRequest: async (method, params, run) => {
      const parsed = AcpRequestPermissionParamsSchema.safeParse(params);
      if (method !== "session/request_permission" || !parsed.success) {
        throw new AcpRpcError(JSONRPC_METHOD_NOT_FOUND, `Not supported: ${method}`);
      }
      if (!run || !turn?.live()) return CANCELLED;
      const known = run.calls.get(parsed.data.toolCall.toolCallId);
      const { asksForEverything } = run.adapter;
      const asked = run.adapter.readRequest(parsed.data, known, run.serverName);
      return permissions.request(parsed.data, { asked, known, asksForEverything }, run);
    },
    onLost: (failure) => waker.noteLost(failure),
  });

  const runTurn = async (run: AcpRun): Promise<AcpTurnResult> => {
    turn = startAcpTurn({
      transport: run.transport,
      sessionId: run.sessionId,
      adapter: run.adapter,
      timings: deps.turnTimings,
      onStuck: () => void agent.stop(),
    });
    deps.onChange();
    const result = await turn.settled;
    turn = null;
    permissions.cancelAll();
    dropAcpTickets();
    // What the provider refused needs a new start, and so does a session the
    // agent has lost.
    const reason = result.outcome.kind === "failed" ? result.outcome.reason : null;
    const anew = reason !== null && (reason === "crashed" || isProviderRefusal(reason));
    if (anew && agent.current() === run) {
      await agent.stop();
    }
    return result;
  };

  const endTurn = (by: "user" | "gate"): boolean => {
    if (!turn?.live()) return false;
    turn.cancel(by);
    permissions.cancelAll();
    dropAcpTickets();
    return true;
  };

  /** The agent last started or asked to start. */
  let lastAgent = deps.adapter().kind;

  const waker = createAcpWaker({
    gate,
    startMode,
    current: agent.current,
    ensureReady: async () => {
      lastAgent = deps.adapter().kind;
      const result = await agent.ensureReady();
      if (result.ok) lastAgent = result.run.adapter.kind;
      return result;
    },
    runTurn,
    otherAiLive: deps.otherAiLive,
    workWaiting: deps.workWaiting,
    unanswered: deps.unanswered,
    reOwe: deps.reOwe,
    notify: (notice) => {
      if (notice.kind === "stopped") lastRunBound = false;
      deps.notify(notice, lastAgent);
    },
    retryMs: deps.retryMs,
    onChange: () => {
      armIdleStop();
      deps.onChange();
    },
  });

  function armIdleStop(): void {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
    const { idleTimeoutMs } = settings.read();
    if (idleTimeoutMs <= 0 || turn || !agent.current()) return;
    idleTimer = setTimeout(() => {
      // It still counts as present: the next message starts it again.
      if (!turn) void agent.stop().then(deps.onChange);
    }, idleTimeoutMs);
    idleTimer.unref();
  }

  const halt = async (by: "user" | "gate"): Promise<boolean> => {
    waker.clear();
    endTurn(by);
    const stopped = agent.stop();
    deps.onChange();
    const gone = await stopped;
    if (!gone) waker.condemn({ code: "stop-failed" });
    deps.onChange();
    return gone;
  };

  const start = async (): Promise<AcpStartResult> => {
    const refusal = deps.gates.refusal();
    if (refusal) return { ok: false, reason: "refused", refusal };
    const closed = gate();
    if (closed) return { ok: false, reason: "closed", gate: closed };
    if (startMode() === "off") await settings.update({ startMode: "on-click" });
    waker.forgetFailures();
    waker.wake({ user: true });
    deps.onChange();
    return { ok: true };
  };

  const stateNow = (refusal: AiRefusal | null): AcpSupervisorState => {
    if (!acpEnabled()) return "unavailable";
    if (refusal) return "unlicensed";
    const { error, starting } = waker.state();
    if (turn) return "busy";
    if (agent.current()) return "ready";
    if (starting) return "starting";
    return error ? "error" : "stopped";
  };

  const status = (): AcpStatusResponse => {
    const refusal = deps.gates.refusal();
    const { error } = waker.state();
    const label = agent.current()?.agentLabel;
    return {
      enabled: acpEnabled(),
      managedAgent: getManagedAgent(),
      agentKind: deps.adapter().kind,
      state: stateNow(refusal),
      startMode: startMode(),
      pendingPermissionCount: permissions.count(),
      ...(gate() === "walkthrough" ? { waitsForSetup: true as const } : {}),
      ...(label ? { agentName: label } : {}),
      ...(error ? { lastError: error.code as AcpErrorCode } : {}),
      ...(error?.detail ? { lastErrorDetail: error.detail } : {}),
      ...(refusal ? { refusal: { reason: refusal.kind, message: refusal.message } } : {}),
    };
  };

  const onEvent = (event: TandemEvent): void => {
    // Every event passes here, whichever agent the user runs.
    const wake = deps.gates.selected() ? wakeForEvent(event, deps) : null;
    if (wake) waker.wake(wake);
  };

  return {
    permissions,
    status,
    start,
    stop: () => {
      waker.latchStopped();
      return halt("user");
    },
    relaunch: async () => {
      await halt("user");
      return start();
    },
    cancel: () => endTurn("user"),
    startModeChanged: async () => {
      if (startMode() === "off") {
        await halt("gate");
        return;
      }
      waker.forgetFailures();
      waker.wake({ ensure: true, work: true });
      deps.onChange();
    },
    gateOpened: () => {
      if (gate() !== null) return;
      waker.wake({ ensure: true, work: true });
      deps.onChange();
    },
    gateClosed: async () => {
      if (gate() !== null) await halt("gate");
    },
    release: async () => {
      const gone = await halt("gate");
      // One that would not close stays chosen, and its error stays shown.
      if (gone) {
        lastRunBound = false;
        waker.forgetFailures();
      }
      return gone;
    },
    wake: waker.wake,
    // Like Claude's: an agent that is idle-stopped or restarting still counts,
    // because it comes back by itself for whatever arrives.
    isPresent: () => {
      const { error, userStopped } = waker.state();
      return (
        lastRunBound && !userStopped && error === null && startMode() !== "off" && gate() === null
      );
    },
    launcherFacts: () => {
      const { error, startPending } = waker.state();
      return {
        running: agent.current() !== null,
        startPending,
        off: startMode() === "off",
        notSetUp: error?.code === "cli-missing",
        stayingDown: error !== null,
        bindFailed: error?.code === "bind-failed",
        startable:
          error?.code !== "cli-missing" && error?.code !== "needs-desktop-app" && gate() === null,
      };
    },
    attachEvents: () => subscribe(onEvent, "internal"),
    detachEvents: () => {
      unsubscribe(onEvent);
      if (idleTimer) clearTimeout(idleTimer);
    },
  };
}
