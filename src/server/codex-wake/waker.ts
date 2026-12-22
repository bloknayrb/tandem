/**
 * When to wake a Codex the user opened, and when not to. This module decides;
 * what it reads and the command it runs are handed in (`index.ts`).
 *
 * `codex queue` answers success once a message is STORED. It says nothing about
 * whether a turn ran, and a message stored for a closed session runs when that
 * session is resumed. So:
 *   - at most one wake is outstanding per thread, until that session starts a
 *     `tandem_checkInbox` (or ten minutes pass, then one more try);
 *   - everything that could forbid the wake is read again immediately before
 *     the command starts, with nothing awaited in between;
 *   - the message says nothing about the work, so one that runs late is harmless.
 *
 * A wake is a paid turn, hence the per-hour ceiling and the give-up after three
 * failures.
 */

import type { WakeableCodex } from "./session.js";
import type { WaitingWork } from "./waiting.js";

/** Gather a burst of comments into one wake. */
export const GATHER_MS = 2_000;
/** A session that called a tool this recently is mid-turn: let it finish. */
export const QUIET_MS = 5_000;
export const OUTSTANDING_MS = 10 * 60_000;
export const RETRY_MS = [5_000, 30_000] as const;
export const MAX_WAKES_PER_HOUR = 60;
const HOUR_MS = 60 * 60_000;

/** What may wake an AI now: comments and chat, only chat (Solo), or nothing. */
export type WakeAllowance = "all" | "chat-only" | "none";

export interface CodexWakerDeps {
  sessions(): WakeableCodex[];
  /** Licence, mode, local model and the setting, read live. A throw is "none". */
  allowance(): WakeAllowance;
  waiting(ownerId: string, documents: boolean): WaitingWork;
  /** Resolves to whether the message was stored. Never rejects. */
  wake(threadId: string): Promise<boolean>;
}

export interface CodexWaker {
  /** Something may be waiting: look, once the burst has settled. */
  look(): void;
  /** This thread called a tool; `polls` when it was `tandem_checkInbox`. */
  noteCall(threadId: string, polls: boolean): void;
  stop(): void;
}

interface ThreadState {
  /** When the wake it has not yet answered was sent. */
  wokenAt?: number;
  /** An unanswered wake has already had its one repeat. */
  repeated: boolean;
  failures: number;
  retryAt: number;
}

export function createCodexWaker(deps: CodexWakerDeps): CodexWaker {
  const threads = new Map<string, ThreadState>();
  const sent: number[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timerAt = Number.POSITIVE_INFINITY;
  let running = false;
  let lookAgain = false;
  let stopped = false;

  /** Look in `ms`, unless a look is already due sooner. */
  function lookIn(ms: number): void {
    if (stopped) return;
    const at = Date.now() + ms;
    if (timer !== undefined && timerAt <= at) return;
    clearTimeout(timer);
    timerAt = at;
    timer = setTimeout(() => {
      timer = undefined;
      void run();
    }, ms);
    timer.unref?.();
  }

  function stateOf(threadId: string): ThreadState {
    let state = threads.get(threadId);
    if (state === undefined) {
      state = { repeated: false, failures: 0, retryAt: 0 };
      threads.set(threadId, state);
    }
    return state;
  }

  function allowance(): WakeAllowance {
    try {
      return deps.allowance();
    } catch {
      return "none";
    }
  }

  /** Whether this thread may be sent a wake now. Books the next look when only time is missing. */
  function due(session: WakeableCodex, state: ThreadState, now: number): boolean {
    if (state.failures > RETRY_MS.length) return false;
    if (state.wokenAt !== undefined) {
      const left = state.wokenAt + OUTSTANDING_MS - now;
      if (left > 0) {
        if (!state.repeated) lookIn(left);
        return false;
      }
      if (state.repeated) return false;
    }
    const wait = Math.max(state.retryAt - now, session.lastSeenAt + QUIET_MS - now);
    if (wait > 0) lookIn(wait);
    return wait <= 0;
  }

  /** The per-hour ceiling. Books the next look for when there is room again. */
  function hasRoom(now: number): boolean {
    while (sent.length > 0 && now - sent[0] >= HOUR_MS) sent.shift();
    if (sent.length < MAX_WAKES_PER_HOUR) return true;
    lookIn(sent[0] + HOUR_MS - now);
    return false;
  }

  /**
   * The next thread to wake, or undefined. Everything is read here, live, and
   * the caller starts the command in the same turn of the event loop. Work
   * nobody owns goes to the most recently active session that may take it,
   * whether or not that one was already woken for it.
   */
  function next(): string | undefined {
    const allowed = allowance();
    if (allowed === "none") return undefined;
    const now = Date.now();
    const spokenFor = new Set<string>();
    for (const session of deps.sessions()) {
      const work = deps.waiting(session.ownerId, allowed === "all");
      const unclaimed = work.claimable.filter((item) => !spokenFor.has(item));
      if (!work.held && unclaimed.length === 0) continue;
      const state = stateOf(session.threadId);
      // One that cannot be woken leaves unowned work to the others.
      if (state.failures <= RETRY_MS.length) for (const item of unclaimed) spokenFor.add(item);
      if (due(session, state, now)) return hasRoom(now) ? session.threadId : undefined;
    }
    return undefined;
  }

  async function wakeOne(threadId: string): Promise<void> {
    const state = stateOf(threadId);
    const wokenAt = Date.now();
    state.repeated = state.wokenAt !== undefined;
    state.wokenAt = wokenAt;
    sent.push(wokenAt);
    if (await deps.wake(threadId)) {
      state.failures = 0;
      if (!state.repeated) lookIn(OUTSTANDING_MS);
      return;
    }
    if (state.wokenAt === wokenAt) state.wokenAt = undefined;
    const delay = RETRY_MS[state.failures++];
    if (delay === undefined) {
      console.error("[Codex] Waking a Codex session failed three times; not trying it again.");
      return;
    }
    state.retryAt = Date.now() + delay;
    lookIn(delay);
  }

  /** One pass, one command at a time. */
  async function run(): Promise<void> {
    if (running) {
      lookAgain = true;
      return;
    }
    running = true;
    try {
      do {
        lookAgain = false;
        const connected = new Set(deps.sessions().map((session) => session.threadId));
        for (const threadId of threads.keys()) {
          if (!connected.has(threadId)) threads.delete(threadId);
        }
        for (let id = next(); id !== undefined && !stopped; id = next()) await wakeOne(id);
      } while (lookAgain && !stopped);
    } catch (err) {
      console.error(
        `[Codex] Could not tell whether Codex has work waiting (${err instanceof Error ? err.name : "error"}).`,
      );
    } finally {
      running = false;
    }
  }

  return {
    look() {
      // Something new: a wake that went unanswered for ten minutes no longer counts.
      const answerBy = Date.now() - OUTSTANDING_MS;
      for (const state of threads.values()) {
        if (state.wokenAt === undefined || state.wokenAt > answerBy) continue;
        state.wokenAt = undefined;
        state.repeated = false;
      }
      lookIn(GATHER_MS);
    },
    noteCall(threadId, polls) {
      const state = threads.get(threadId);
      if (state === undefined) return;
      state.failures = 0;
      state.retryAt = 0;
      if (!polls) return;
      state.wokenAt = undefined;
      state.repeated = false;
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      timer = undefined;
    },
  };
}
