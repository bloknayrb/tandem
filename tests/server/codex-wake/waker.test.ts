import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { WakeableCodex } from "../../../src/server/codex-wake/session.js";
import { NOTHING_WAITING, type WaitingWork } from "../../../src/server/codex-wake/waiting.js";
import {
  createCodexWaker,
  GATHER_MS,
  MAX_WAKES_PER_HOUR,
  OUTSTANDING_MS,
  QUIET_MS,
  RETRY_MS,
  type WakeAllowance,
} from "../../../src/server/codex-wake/waker.js";

/**
 * When a Codex the user opened is woken. Every wake is a paid turn, so most of
 * these count wakes that must not happen.
 */

const HELD: WaitingWork = { held: true, claimable: [] };
const unowned = (...claimable: string[]): WaitingWork => ({ held: false, claimable });

let sessions: WakeableCodex[];
let allowed: () => WakeAllowance;
let work: Record<string, WaitingWork>;
let outcome: (threadId: string) => boolean | Promise<boolean>;
let woken: string[];
let askedDocuments: boolean[];
let waker: ReturnType<typeof createCodexWaker>;

const session = (name: string, lastSeenAt = 0): WakeableCodex => ({
  threadId: `thread-${name}`,
  ownerId: `owner-${name}`,
  lastSeenAt,
});

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000 });
  vi.spyOn(console, "error").mockImplementation(() => {});
  sessions = [session("a")];
  allowed = () => "all";
  work = { "owner-a": HELD };
  outcome = () => true;
  woken = [];
  askedDocuments = [];
  waker = createCodexWaker({
    sessions: () => [...sessions].sort((x, y) => y.lastSeenAt - x.lastSeenAt),
    allowance: () => allowed(),
    waiting: (ownerId, documents) => {
      askedDocuments.push(documents);
      return work[ownerId] ?? NOTHING_WAITING;
    },
    wake: async (threadId) => {
      woken.push(threadId);
      return outcome(threadId);
    },
  });
});

afterEach(() => {
  waker.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe("one wake for one piece of news", () => {
  it("gathers a burst into one wake", async () => {
    for (let i = 0; i < 5; i++) {
      waker.look();
      await pass(100);
    }
    expect(woken).toEqual([]);
    await pass(GATHER_MS);
    expect(woken).toEqual(["thread-a"]);
  });

  it("does not wake a session with nothing waiting", async () => {
    work = {};
    waker.look();
    await pass(GATHER_MS);
    expect(woken).toEqual([]);
  });

  it("sends no second wake while the first is unanswered", async () => {
    waker.look();
    await pass(GATHER_MS);
    waker.look();
    await pass(OUTSTANDING_MS / 2);
    expect(woken).toHaveLength(1);
  });

  it("wakes again for news that comes after the session polled", async () => {
    waker.look();
    await pass(GATHER_MS);
    waker.noteCall("thread-a", true);
    waker.look();
    await pass(GATHER_MS);
    expect(woken).toHaveLength(2);
  });

  it("does not count a call that is not a poll as an answer", async () => {
    waker.look();
    await pass(GATHER_MS);
    waker.noteCall("thread-a", false);
    waker.look();
    await pass(GATHER_MS);
    expect(woken).toHaveLength(1);
  });

  it("repeats an unanswered wake once, then waits for news", async () => {
    waker.look();
    await pass(GATHER_MS + OUTSTANDING_MS);
    expect(woken).toHaveLength(2);
    await pass(OUTSTANDING_MS * 5);
    expect(woken).toHaveLength(2);
    waker.look();
    await pass(GATHER_MS);
    expect(woken).toHaveLength(3);
  });

  it("does not repeat a wake whose work was dealt with", async () => {
    waker.look();
    await pass(GATHER_MS);
    work = {};
    await pass(OUTSTANDING_MS * 2);
    expect(woken).toHaveLength(1);
  });

  it("lets a session that is mid-turn finish first", async () => {
    sessions = [session("a", Date.now() + GATHER_MS)];
    waker.look();
    await pass(GATHER_MS + QUIET_MS - 1);
    expect(woken).toEqual([]);
    await pass(1);
    expect(woken).toEqual(["thread-a"]);
  });
});

describe("what forbids a wake is read right before it", () => {
  it.each(["none", "throws"] as const)("allowance turning to %s while gathering", async (how) => {
    waker.look();
    await pass(GATHER_MS - 1);
    allowed = () => {
      if (how === "throws") throw new Error("unreadable");
      return "none";
    };
    await pass(OUTSTANDING_MS);
    expect(woken).toEqual([]);
  });

  it("a session that disconnects while gathering", async () => {
    waker.look();
    sessions = [];
    await pass(GATHER_MS);
    expect(woken).toEqual([]);
  });

  it("allowance turning to none while another session's command runs", async () => {
    sessions = [session("a", 2), session("b", 1)];
    work = { "owner-a": HELD, "owner-b": HELD };
    outcome = () => {
      allowed = () => "none";
      return true;
    };
    waker.look();
    await pass(GATHER_MS);
    expect(woken).toEqual(["thread-a"]);
  });

  it("asks about documents only when they may reach an AI", async () => {
    allowed = () => "chat-only";
    waker.look();
    await pass(GATHER_MS);
    expect(new Set(askedDocuments)).toEqual(new Set([false]));
  });

  it("stop() ends a look that is already booked", async () => {
    waker.look();
    waker.stop();
    await pass(GATHER_MS);
    waker.look();
    await pass(GATHER_MS);
    expect(woken).toEqual([]);
  });
});

describe("several sessions", () => {
  beforeEach(() => {
    sessions = [session("a", 1), session("b", 2)];
  });

  it("wakes only the most recently active one for work nobody owns", async () => {
    work = { "owner-a": unowned("document:d"), "owner-b": unowned("document:d") };
    waker.look();
    await pass(GATHER_MS);
    waker.look();
    await pass(GATHER_MS);
    expect(woken).toEqual(["thread-b"]);
  });

  it("wakes each for work of its own", async () => {
    work = { "owner-a": HELD, "owner-b": HELD };
    waker.look();
    await pass(GATHER_MS);
    expect(woken).toEqual(["thread-b", "thread-a"]);
  });

  it("gives unowned work to the other one once a session cannot be woken", async () => {
    work = { "owner-a": unowned("chat:m"), "owner-b": unowned("chat:m") };
    outcome = (threadId) => threadId === "thread-a";
    waker.look();
    await pass(GATHER_MS + RETRY_MS[0] + RETRY_MS[1]);
    expect(woken).toEqual(["thread-b", "thread-b", "thread-b", "thread-a"]);
  });
});

describe("a command that fails", () => {
  it("is tried three times, then not again until the session calls a tool", async () => {
    outcome = () => false;
    waker.look();
    await pass(GATHER_MS);
    expect(woken).toHaveLength(1);
    await pass(RETRY_MS[0]);
    expect(woken).toHaveLength(2);
    await pass(RETRY_MS[1]);
    expect(woken).toHaveLength(3);
    waker.look();
    await pass(OUTSTANDING_MS * 3);
    expect(woken).toHaveLength(3);
    waker.noteCall("thread-a", false);
    waker.look();
    await pass(GATHER_MS);
    expect(woken).toHaveLength(4);
  });

  it("does not undo a poll that arrived while the command ran", async () => {
    let finish: (ok: boolean) => void = () => {};
    outcome = () => new Promise<boolean>((resolve) => (finish = resolve));
    waker.look();
    await pass(GATHER_MS);
    waker.noteCall("thread-a", true);
    work = {};
    finish(true);
    await pass(OUTSTANDING_MS * 2);
    expect(woken).toHaveLength(1);
  });

  it("news during a slow command is looked at once it ends", async () => {
    sessions = [session("a", 2), session("b", 1)];
    let finish: (ok: boolean) => void = () => {};
    outcome = (id) => (id === "thread-a" ? new Promise<boolean>((r) => (finish = r)) : true);
    waker.look();
    await pass(GATHER_MS);
    work = { "owner-b": HELD };
    waker.look();
    await pass(GATHER_MS);
    expect(woken).toEqual(["thread-a"]);
    finish(true);
    await pass(0);
    expect(woken).toEqual(["thread-a", "thread-b"]);
  });
});

it(`never sends more than ${MAX_WAKES_PER_HOUR} an hour, and goes on after it`, async () => {
  const start = Date.now();
  for (let i = 0; i < MAX_WAKES_PER_HOUR + 10; i++) {
    waker.noteCall("thread-a", true);
    waker.look();
    await pass(GATHER_MS);
  }
  expect(woken).toHaveLength(MAX_WAKES_PER_HOUR);
  await pass(60 * 60_000 - (Date.now() - start) + GATHER_MS);
  expect(woken).toHaveLength(MAX_WAKES_PER_HOUR + 1);
});
