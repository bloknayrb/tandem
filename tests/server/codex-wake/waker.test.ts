import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { WakeableCodex } from "../../../src/server/codex-wake/session.js";
import type { WaitingItem } from "../../../src/server/codex-wake/waiting.js";
import {
  createCodexWaker,
  GATHER_MS,
  MAX_WAKES_PER_HOUR,
  OUTSTANDING_MS,
  QUIET_MS,
  REFUSED_MS,
  RETRY_MS,
  type WakeAllowance,
} from "../../../src/server/codex-wake/waker.js";

/**
 * When a Codex the user opened is woken. Every wake is a paid turn, so most of
 * these count wakes that must not happen.
 */

const item = (key: string, documentId = "d"): WaitingItem => ({ key, documentId });
const HELD = [item("c1")];
const unowned = (name: string): WaitingItem[] => [{ key: `in ${name}`, unowned: name }];

let sessions: WakeableCodex[];
let allowed: () => WakeAllowance;
let work: Record<string, WaitingItem[]>;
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
      return work[ownerId] ?? [];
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
const poll = (name = "a", documentId?: string) =>
  waker.noteCall(`thread-${name}`, `owner-${name}`, documentId ? { documentId } : {});
const call = (name = "a") => waker.noteCall(`thread-${name}`, `owner-${name}`);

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

  it("wakes again for news that comes after the session polled, and only for news", async () => {
    waker.look();
    await pass(GATHER_MS);
    poll();
    waker.look();
    // It was handed c1. That c1 still waits (nothing has said it arrived) is no reason.
    await pass(OUTSTANDING_MS * 20);
    expect(woken).toHaveLength(1);
    work = { "owner-a": [...HELD, item("c2")] };
    waker.look();
    await pass(GATHER_MS);
    expect(woken).toHaveLength(2);
  });

  it("does not wake for what a poll handed out before any wake", async () => {
    poll();
    waker.look();
    await pass(OUTSTANDING_MS * 2);
    expect(woken).toEqual([]);
  });

  it("a poll of one document hands out that document's comments, and chat", async () => {
    work = { "owner-a": [item("c1"), item("c2", "other"), { key: "chat:m" }] };
    poll("a", "d");
    work = { "owner-a": [item("c1"), { key: "chat:m" }] };
    waker.look();
    await pass(GATHER_MS);
    expect(woken).toEqual([]);
    work = { "owner-a": [item("c1"), item("c2", "other")] };
    waker.look();
    await pass(GATHER_MS);
    expect(woken).toHaveLength(1);
  });

  it("an item that went away and is owed again is news; one Solo only hides is not", async () => {
    poll();
    allowed = () => "chat-only";
    work = {};
    waker.look();
    await pass(GATHER_MS);
    allowed = () => "all";
    work = { "owner-a": HELD };
    waker.look();
    await pass(GATHER_MS);
    expect(woken).toEqual([]);
    work = {};
    waker.look();
    await pass(GATHER_MS);
    work = { "owner-a": HELD };
    waker.look();
    await pass(GATHER_MS);
    expect(woken).toHaveLength(1);
  });

  it("does not count a call that is not a poll as an answer", async () => {
    waker.look();
    await pass(GATHER_MS);
    call();
    waker.look();
    await pass(GATHER_MS);
    expect(woken).toHaveLength(1);
  });

  it("repeats an unanswered wake once, then only for news, and ever more rarely", async () => {
    waker.look();
    await pass(GATHER_MS + OUTSTANDING_MS);
    expect(woken).toHaveLength(2);
    await pass(OUTSTANDING_MS * 30);
    waker.look();
    await pass(GATHER_MS);
    expect(woken).toHaveLength(2);
    // A comment every ten minutes for eight hours, and nobody at the terminal.
    for (let i = 0; i < 48; i++) {
      work = { "owner-a": [...HELD, item(`n${i}`)] };
      waker.look();
      await pass(OUTSTANDING_MS);
    }
    expect(woken.length).toBeLessThanOrEqual(8);
  });

  it("news soon after the repeat is not lost", async () => {
    waker.look();
    await pass(GATHER_MS + OUTSTANDING_MS);
    work = { "owner-a": [...HELD, item("c2")] };
    waker.look();
    await pass(OUTSTANDING_MS * 2);
    expect(woken).toHaveLength(3);
  });

  it("a session whose connection drops for a moment still has its wake outstanding", async () => {
    waker.look();
    await pass(GATHER_MS);
    const was = sessions;
    sessions = [];
    waker.look();
    await pass(GATHER_MS);
    sessions = was;
    waker.look();
    await pass(GATHER_MS);
    expect(woken).toHaveLength(1);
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

  it("does not hand unowned work to another while the one woken may still answer", async () => {
    work = { "owner-a": unowned("document:d"), "owner-b": unowned("document:d") };
    waker.look();
    await pass(GATHER_MS);
    sessions = [session("a", 3), session("b", 2)];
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
    call();
    waker.look();
    await pass(GATHER_MS);
    expect(woken).toHaveLength(4);
  });

  it("retries for new work after wakes that went unanswered", async () => {
    waker.look();
    await pass(GATHER_MS + OUTSTANDING_MS);
    expect(woken).toHaveLength(2);
    work = { "owner-a": [...HELD, item("c2")] };
    outcome = () => woken.length > 3;
    waker.look();
    await pass(OUTSTANDING_MS * 2);
    expect(woken).toHaveLength(3);
    await pass(RETRY_MS[0] + GATHER_MS);
    expect(woken).toHaveLength(4);
  });

  it("asks again when a refusal ends with no event", async () => {
    allowed = () => "none";
    waker.look();
    await pass(GATHER_MS + REFUSED_MS);
    expect(woken).toHaveLength(0);
    allowed = () => "all";
    await pass(REFUSED_MS);
    expect(woken).toHaveLength(1);
  });

  it("does not undo a poll that arrived while the command ran", async () => {
    let finish: (ok: boolean) => void = () => {};
    outcome = () => new Promise<boolean>((resolve) => (finish = resolve));
    waker.look();
    await pass(GATHER_MS);
    poll();
    finish(false);
    await pass(OUTSTANDING_MS * 2);
    expect(woken).toHaveLength(1);
    // And news is not held back as if a wake were still outstanding.
    outcome = () => true;
    work = { "owner-a": [...HELD, item("c2")] };
    waker.look();
    await pass(GATHER_MS);
    expect(woken).toHaveLength(2);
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
    poll();
    work = { "owner-a": [item(`n${i}`)] };
    waker.look();
    await pass(GATHER_MS);
  }
  expect(woken).toHaveLength(MAX_WAKES_PER_HOUR);
  await pass(60 * 60_000 - (Date.now() - start) + GATHER_MS);
  expect(woken).toHaveLength(MAX_WAKES_PER_HOUR + 1);
});
