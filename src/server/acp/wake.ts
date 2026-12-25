import type { AcpStartMode } from "../../shared/acp/contract.js";
import type { AcpRun, AcpStartFailure } from "./agent-process.js";
import { type AcpGate, startsUnasked } from "./gates.js";
import { type AcpTurnFailure, type AcpTurnResult, isProviderRefusal } from "./turns.js";

/**
 * When the managed agent runs, and when it is given a turn (ADR-060).
 *
 * Something outside happens (a chat message, a document coming to Tandem's
 * agent, a gate opening) and raises a wake. One loop takes the wakes that have
 * gathered and makes one pass over them: start the agent if one of them is
 * reason enough, then prompt it if work is waiting. Wakes raised during a pass
 * or its turn get the next one.
 *
 * A turn never earns another by itself. Waiting work the agent was already
 * handed and left stays waiting, so without a new wake it is not asked again.
 */

const RETRY_MS = 5_000;
const CRASH_LIMIT = 3;
const CRASH_WINDOW_MS = 10 * 60_000;

/** What a wake says; each is a different reason to start a stopped agent. */
export interface AcpWake {
  /** The user's own Start. */
  user?: true;
  /** The agent is meant to be running: boot, or a gate that opened. */
  ensure?: true;
  /** The user wrote to the agent. */
  direct?: true;
  /** Something may be waiting. */
  work?: true;
  /** Not a request, but a running agent should hear of it. */
  news?: true;
}

export type AcpNotice =
  | { kind: "no-answer" }
  | { kind: "turn-failed"; reason: AcpTurnFailure; changed: boolean }
  | { kind: "stopped"; failure: AcpStartFailure; changed?: true };

export interface AcpWakeDeps {
  gate: () => AcpGate | null;
  startMode: () => AcpStartMode;
  current: () => AcpRun | null;
  ensureReady: () => Promise<{ ok: true; run: AcpRun } | { ok: false; failure: AcpStartFailure }>;
  runTurn: (run: AcpRun) => Promise<AcpTurnResult>;
  otherAiLive: () => boolean;
  workWaiting: () => boolean;
  unanswered: () => boolean;
  reOwe: () => void;
  notify: (notice: AcpNotice) => void;
  /** Anything `state()` answers may have changed. */
  onChange: () => void;
  retryMs?: number;
}

export interface AcpWakeState {
  /** It will not start again by itself. */
  error: AcpStartFailure | null;
  starting: boolean;
  startPending: boolean;
  userStopped: boolean;
}

export interface AcpWaker {
  wake(wake: AcpWake): void;
  /** Run `fn`, whose own wakes are answered by the pass already under way. */
  within(fn: () => void): void;
  /** The user stopped the agent; only the user starts it again. */
  latchStopped(): void;
  /** Settings changed or the user acted: earlier failures no longer count. */
  forgetFailures(): void;
  /** The agent did something it must never do: it stays down. */
  condemn(failure: AcpStartFailure): void;
  /** A running agent ended by itself. */
  noteLost(failure: AcpStartFailure): void;
  /** Drop everything owed (a stop, a switch). */
  clear(): void;
  state(): AcpWakeState;
}

/** Failures another try could get past. The others need the user first. */
const TRANSIENT: ReadonlySet<AcpStartFailure["code"]> = new Set([
  "crashed",
  "handshake-failed",
  "protocol-error",
  "spawn-failed",
  "bind-failed",
]);

/** Failures the user repairs outside Tandem, so their next message tries again. */
const REPAIRABLE: ReadonlySet<AcpStartFailure["code"]> = new Set([
  "cli-missing",
  "cli-unusable",
  "install-unfinished",
  "unsupported-version",
  "reaper-missing",
  "auth-required",
  "usage-limit",
  "workdir-not-empty",
  "config-unreadable",
  "config-conflict",
]);

export function createAcpWaker(deps: AcpWakeDeps): AcpWaker {
  let pending: AcpWake | null = null;
  let looping = false;
  let starting = false;
  let quiet = false;
  let userStopped = false;
  let error: AcpStartFailure | null = null;
  /** A failed turn's work, to be tried once more. */
  let owed = false;
  let retried = false;
  /** Given up on: only something new may bring the waiting work back. */
  let onHold = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let crashes: number[] = [];

  const cancelRetry = (): void => {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
  };

  const scheduleRetry = (): void => {
    cancelRetry();
    retryTimer = setTimeout(() => {
      retryTimer = null;
      raise({ ensure: true });
    }, deps.retryMs ?? RETRY_MS);
  };

  const giveUp = (failure: AcpStartFailure, changed = false): void => {
    error = failure;
    owed = false;
    cancelRetry();
    deps.notify({ kind: "stopped", failure, ...(changed ? { changed } : {}) });
  };

  /** Count a passing failure; true while another try is still allowed. */
  const mayRetry = (failure: AcpStartFailure): boolean => {
    if (!TRANSIENT.has(failure.code)) return false;
    const since = Date.now() - CRASH_WINDOW_MS;
    crashes = [...crashes.filter((at) => at > since), Date.now()];
    return crashes.length < CRASH_LIMIT;
  };

  const mayStart = (wake: AcpWake): boolean =>
    wake.user === true ||
    owed ||
    (wake.ensure === true && startsUnasked(deps.startMode())) ||
    (wake.direct === true && !deps.otherAiLive()) ||
    ((wake.work === true || wake.direct === true) && deps.workWaiting());

  const closed = (): boolean =>
    userStopped || error !== null || deps.startMode() === "off" || deps.gate() !== null;

  const start = async (): Promise<AcpRun | null> => {
    starting = true;
    deps.onChange();
    const began = Date.now();
    const result = await deps.ensureReady();
    starting = false;
    if (result.ok) {
      cancelRetry();
      deps.onChange();
      return result.run;
    }
    // Earlier failures don't age while a start waits. An agent that never answers
    // takes minutes each time, and would otherwise be started for ever.
    const waited = Date.now() - began;
    crashes = crashes.map((at) => at + waited);
    const { failure } = result;
    if (failure.code !== "stopped" && failure.code !== "gate-closed") {
      if (mayRetry(failure)) {
        owed = true;
        scheduleRetry();
      } else {
        giveUp(failure);
      }
    }
    deps.onChange();
    return null;
  };

  const afterTurn = (result: AcpTurnResult, waited: boolean): void => {
    const { outcome, changed } = result;
    if (outcome.kind !== "failed") {
      retried = false;
      if (outcome.kind === "done" && waited && !result.replied && !pending && deps.unanswered()) {
        deps.notify({ kind: "no-answer" });
      }
      return;
    }
    deps.reOwe();
    if (isProviderRefusal(outcome.reason)) {
      retried = false;
      return giveUp({ code: outcome.reason }, changed);
    }
    // An edit already made would be made twice.
    if (retried || changed) {
      retried = false;
      onHold = true;
      deps.notify({ kind: "turn-failed", reason: outcome.reason, changed });
      return;
    }
    retried = true;
    owed = true;
    scheduleRetry();
  };

  /** What a wake lifts: a new request ends a wait, and only the user's word
   *  undoes the user's Stop. */
  const lift = (wake: AcpWake): void => {
    if (wake.user || wake.direct || wake.work) onHold = false;
    if (!wake.user && !(wake.direct && !deps.otherAiLive())) return;
    userStopped = false;
    // The user may have put it right meanwhile.
    if (error && REPAIRABLE.has(error.code)) error = null;
  };

  const prompt = async (run: AcpRun, forNews: boolean): Promise<void> => {
    const waiting = deps.workWaiting() && !onHold;
    owed = false;
    if (!waiting && !forNews) return;
    cancelRetry();
    afterTurn(await deps.runTurn(run), waiting);
  };

  const pass = async (wake: AcpWake): Promise<void> => {
    lift(wake);
    if (closed()) return;
    const running = deps.current();
    if (!running && !mayStart(wake)) return;
    const run = running ?? (await start());
    // Asked again: starting takes a while, and a stop does not wait for it.
    if (!run || closed() || deps.current() !== run) return;
    await prompt(run, wake.news === true && running !== null);
  };

  const loop = async (): Promise<void> => {
    looping = true;
    // Whoever raised the wake is still in the middle of its own work.
    await Promise.resolve();
    while (pending) {
      const wake = pending;
      pending = null;
      try {
        await pass(wake);
      } catch (err) {
        console.error("[Tandem][ACP] Waking the agent failed:", err);
      }
    }
    looping = false;
    deps.onChange();
  };

  const raise = (wake: AcpWake): void => {
    if (quiet) return;
    pending = { ...pending, ...wake };
    if (!looping) void loop();
  };

  return {
    wake: raise,
    within: (fn) => {
      quiet = true;
      try {
        fn();
      } finally {
        quiet = false;
      }
    },
    latchStopped: () => {
      userStopped = true;
    },
    forgetFailures: () => {
      userStopped = false;
      error = null;
      crashes = [];
      retried = false;
      onHold = false;
    },
    condemn: (failure) => {
      giveUp(failure);
      deps.onChange();
    },
    noteLost: (failure) => {
      if (mayRetry(failure)) scheduleRetry();
      else giveUp(failure);
      deps.onChange();
    },
    clear: () => {
      pending = null;
      owed = false;
      retried = false;
      cancelRetry();
    },
    state: () => ({
      error,
      starting,
      startPending: starting || retryTimer !== null || (looping && deps.current() === null),
      userStopped,
    }),
  };
}
