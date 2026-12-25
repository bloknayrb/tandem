/**
 * When to wake a Codex the user opened, and when not to. This module decides;
 * what it reads and the command it runs are handed in (`index.ts`).
 *
 * `codex queue` answers success once a message is STORED. It says nothing about
 * whether a turn ran, and a message stored for a closed session runs when that
 * session is resumed. So:
 *   - a session is woken only for something no poll of its has handed it;
 *   - a wake is outstanding until that session starts a `tandem_checkInbox`.
 *     Meanwhile news needs no second wake: the message is the same for all.
 *     After ten minutes it is repeated once, and after that only news repeats
 *     it, each time after twice as long, so a session left at a prompt does
 *     not collect a pile of paid turns;
 *   - everything that could forbid the wake is read again immediately before
 *     the command starts, with nothing awaited in between;
 *   - the message says nothing about the work, so one that runs late is harmless.
 *
 * A wake is a paid turn, hence also the per-hour ceiling. After three failures it
 * gives up, and each time the session is seen using a tool it tries once more.
 */

import type { WakeableCodex } from "./session.js";
import type { Waiting, WaitingItem } from "./waiting.js";

/** Gather a burst of comments into one wake. */
export const GATHER_MS = 2_000;
/** A session that called a tool this recently is mid-turn: let it finish. */
export const QUIET_MS = 5_000;
export const OUTSTANDING_MS = 10 * 60_000;
/** The longest an unanswered wake holds back the next one (also what a timer can hold). */
export const LONGEST_OUTSTANDING_MS = 24 * 60 * 60_000;
export const RETRY_MS = [5_000, 30_000] as const;
/** How often to ask again while nothing may reach an AI, or after a look that failed. */
export const REFUSED_MS = 60_000;
export const MAX_WAKES_PER_HOUR = 60;
const HOUR_MS = 60 * 60_000;
/** Threads remembered at once. A client can name a new one in every request. */
const MAX_THREADS = 200;

/** What may wake an AI now: comments and chat, only chat (Solo), or nothing. */
export type WakeAllowance = "all" | "chat-only" | "none";

export interface CodexWakerDeps {
  sessions(): WakeableCodex[];
  /** Licence, mode, local model and the setting, read live. A throw is "none". */
  allowance(): WakeAllowance;
  waiting(ownerId: string, documents: boolean): Waiting;
  /** Resolves to whether the message was, or may have been, stored. Never rejects. */
  wake(threadId: string): Promise<boolean>;
}

/** A `tandem_checkInbox`: of one document (and chat), or of everything. */
export interface Poll {
  readonly documentId?: string;
}

export interface CodexWaker {
  /** Something may be waiting: look, once the burst has settled. */
  look(): void;
  /** This session called a tool. Called before the tool runs. */
  noteCall(threadId: string, ownerId: string, poll?: Poll): void;
  stop(): void;
}

interface ThreadState {
  /** Waiting items a poll has already handed it. */
  handed: ReadonlyMap<string, WaitingItem>;
  /** Wakes sent since its last poll, when the last one was, and what it was for. */
  unanswered: number;
  wokenAt: number;
  wokenFor: ReadonlySet<string>;
  failures: number;
  retryAt: number;
  connectedAt: number;
}

export function createCodexWaker(deps: CodexWakerDeps): CodexWaker {
  const threads = new Map<string, ThreadState>();
  const sent: number[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timerAt = Number.POSITIVE_INFINITY;
  let running = false;
  let stopped = false;

  /** Look in `ms`, unless a look is already due sooner. */
  function lookIn(ms: number): void {
    if (stopped) return;
    const at = Date.now() + ms;
    if (timerAt <= at) return;
    clearTimeout(timer);
    timerAt = at;
    timer = setTimeout(() => {
      timerAt = Number.POSITIVE_INFINITY;
      void run();
    }, ms);
    timer.unref?.();
  }

  function stateOf(threadId: string): ThreadState {
    let state = threads.get(threadId);
    if (state === undefined) {
      const none = new Set<string>();
      state = {
        handed: new Map(),
        unanswered: 0,
        wokenAt: 0,
        wokenFor: none,
        failures: 0,
        retryAt: 0,
        connectedAt: Date.now(),
      };
      threads.set(threadId, state);
      // The first key is the one added longest ago.
      if (threads.size > MAX_THREADS) threads.delete(threads.keys().next().value as string);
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

  /** Whether waking this session again could still help. */
  const givenUp = (state: ThreadState): boolean => state.failures > RETRY_MS.length;

  /** Whether it may be sent a wake for `items` now. Books the next look when only time is missing. */
  function due(
    session: WakeableCodex,
    state: ThreadState,
    items: readonly WaitingItem[],
    now: number,
  ): boolean {
    if (givenUp(state)) return false;
    let from = Math.max(state.retryAt, session.lastSeenAt + QUIET_MS);
    if (state.unanswered > 0) {
      const news = items.some((item) => !state.wokenFor.has(item.key));
      if (state.unanswered > 1 && !news) return false;
      const outstanding = OUTSTANDING_MS * 2 ** (state.unanswered - 1);
      from = Math.max(from, state.wokenAt + Math.min(outstanding, LONGEST_OUTSTANDING_MS));
    }
    if (from > now) lookIn(from - now);
    return from <= now;
  }

  /** The per-hour ceiling. Books the next look for when there is room again. */
  function hasRoom(now: number): boolean {
    while (sent.length > 0 && now - sent[0] >= HOUR_MS) sent.shift();
    if (sent.length < MAX_WAKES_PER_HOUR) return true;
    lookIn(sent[0] + HOUR_MS - now);
    return false;
  }

  /**
   * The next thread to wake and what for, or undefined. Everything is read
   * here, live, and the caller starts the command in the same turn of the
   * event loop. Work nobody owns goes to one session: one already woken and
   * still expected to answer, else the most recently active that may take it.
   */
  function next(): { state: ThreadState; threadId: string; items: WaitingItem[] } | undefined {
    const allowed = allowance();
    if (allowed === "none") {
      // Not every refusal ends with an event (a licence, a local model).
      lookIn(REFUSED_MS);
      return undefined;
    }
    const now = Date.now();
    const expected = (session: WakeableCodex) =>
      threads.get(session.threadId)?.unanswered === 1 ? 0 : 1;
    const spokenFor = new Set<string>();
    for (const session of deps.sessions().sort((a, b) => expected(a) - expected(b))) {
      const state = stateOf(session.threadId);
      const waiting = deps.waiting(session.ownerId, allowed === "all");
      // Drop what stopped waiting: an item that comes back after a change of owner is news.
      if (allowed === "all") {
        const still = new Set(waiting.items.map((item) => item.key));
        state.handed = new Map(
          [...state.handed].filter(([key, item]) => still.has(key) || !waiting.settled(item)),
        );
      }
      const items = waiting.items.filter(
        ({ key, unowned }) =>
          !state.handed.has(key) && (unowned === undefined || !spokenFor.has(unowned)),
      );
      if (items.length === 0) continue;
      const ready = due(session, state, items, now);
      if (ready && !hasRoom(now)) return undefined;
      if (ready) return { state, threadId: session.threadId, items };
      // One that is not answering leaves unowned work to the others.
      if (givenUp(state) || state.unanswered > 1) continue;
      for (const { unowned } of items) if (unowned !== undefined) spokenFor.add(unowned);
    }
    return undefined;
  }

  async function wakeOne({
    state,
    threadId,
    items,
  }: NonNullable<ReturnType<typeof next>>): Promise<void> {
    const { unanswered, wokenAt: lastWokenAt, wokenFor } = state;
    const wokenAt = Date.now();
    state.unanswered++;
    state.wokenAt = wokenAt;
    state.wokenFor = new Set(items.map((item) => item.key));
    if (await deps.wake(threadId)) {
      sent.push(wokenAt);
      state.failures = 0;
      return;
    }
    // Nothing was stored, unless the session polled meanwhile: then it is clear already.
    if (state.unanswered > 0) Object.assign(state, { unanswered, wokenAt: lastWokenAt, wokenFor });
    const delay = RETRY_MS[state.failures++];
    if (delay === undefined) {
      console.error("[Codex] Waking a Codex session failed three times; not trying it again.");
      return;
    }
    state.retryAt = Date.now() + delay;
  }

  /** Forget a thread an hour after it left. Sooner would forget a wake still stored for it. */
  function forgetGone(): void {
    const now = Date.now();
    for (const { threadId } of deps.sessions()) stateOf(threadId).connectedAt = now;
    for (const [threadId, state] of threads) {
      if (now - state.connectedAt > HOUR_MS) threads.delete(threadId);
    }
  }

  /** One pass, one command at a time. */
  async function run(): Promise<void> {
    // The loop below reads everything again after each command.
    if (running) return;
    running = true;
    try {
      forgetGone();
      for (let to = next(); to !== undefined && !stopped; to = next()) await wakeOne(to);
    } catch (err) {
      console.error(
        `[Codex] Could not tell whether Codex has work waiting (${err instanceof Error ? err.name : "error"}).`,
      );
      // The work that asked for this look still waits, and may bring no other event.
      lookIn(REFUSED_MS);
    } finally {
      running = false;
    }
  }

  return {
    look: () => lookIn(GATHER_MS),
    noteCall(threadId, ownerId, poll) {
      const state = stateOf(threadId);
      if (state.failures > 0) {
        // It may be reachable again: one more try for what still waits. Not
        // three, or a command that always fails would run after every call.
        state.failures = Math.min(state.failures, RETRY_MS.length);
        state.retryAt = 0;
        lookIn(GATHER_MS);
      }
      if (poll === undefined) return;
      state.unanswered = 0;
      const handed = new Map(state.handed);
      for (const item of deps.waiting(ownerId, true).items) {
        const asked = poll.documentId === undefined || item.documentId === undefined;
        if (asked || item.documentId === poll.documentId) handed.set(item.key, item);
      }
      state.handed = handed;
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
