import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CLAUDE_DESKTOP_CLIENT_NAME,
  type ClosableServer,
  countDistinctClients,
  createMcpSessionRegistry,
  hasLiveEntryFor,
  hasLiveEntryOtherThan,
  isLiveEntry,
  LIVE_RECENT_MS,
  readClientName,
} from "../../src/server/mcp/transport-registry.js";

/** Minimal stand-in for an McpServer — the registry only ever calls close(). */
function fakeServer(): ClosableServer & { close: ReturnType<typeof vi.fn> } {
  return { close: vi.fn(async () => {}) };
}

/** Controllable clock so LRU/TTL assertions don't depend on wall time. */
function clock(start = 1_000) {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

describe("createMcpSessionRegistry", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("stores and retrieves sessions by id", async () => {
    const reg = createMcpSessionRegistry();
    const server = fakeServer();
    await reg.add({ sessionId: "s1", server, transport: {} });

    expect(reg.size).toBe(1);
    expect(reg.get("s1")?.server).toBe(server);
    expect(reg.get("nope")).toBeUndefined();
  });

  it("returns undefined for a missing session id rather than throwing", () => {
    // The /mcp route passes the raw header through, which is undefined when the
    // client omits it — that must read as "unknown session", i.e. a 404.
    const reg = createMcpSessionRegistry();
    expect(reg.get(undefined)).toBeUndefined();
  });

  it("keeps sessions independent — adding one never evicts another", async () => {
    // The regression this whole module exists to prevent (#438 §2.1): a second
    // initialize used to tear down the first client's transport.
    const reg = createMcpSessionRegistry();
    const first = fakeServer();
    await reg.add({ sessionId: "s1", server: first, transport: {} });
    await reg.add({ sessionId: "s2", server: fakeServer(), transport: {} });

    expect(reg.size).toBe(2);
    expect(reg.get("s1")).toBeDefined();
    expect(first.close).not.toHaveBeenCalled();
  });

  it("evicts the least-recently-used session when the cap is reached", async () => {
    const c = clock();
    const evicted: Array<[string, string]> = [];
    const reg = createMcpSessionRegistry({
      maxSessions: 2,
      now: c.now,
      onEvicted: (e, reason) => evicted.push([e.sessionId, reason]),
    });

    const oldest = fakeServer();
    await reg.add({ sessionId: "s1", server: oldest, transport: {} });
    c.advance(10);
    await reg.add({ sessionId: "s2", server: fakeServer(), transport: {} });

    // Touch s1 so s2 becomes the LRU — proves eviction tracks recency, not
    // insertion order.
    c.advance(10);
    reg.touch("s1");
    c.advance(10);
    await reg.add({ sessionId: "s3", server: fakeServer(), transport: {} });

    expect(reg.size).toBe(2);
    expect(reg.get("s2")).toBeUndefined();
    expect(reg.get("s1")).toBeDefined();
    expect(oldest.close).not.toHaveBeenCalled();
    expect(evicted).toEqual([["s2", "lru"]]);
  });

  it("replaces rather than stacks when the same session id re-initializes", async () => {
    const reg = createMcpSessionRegistry();
    const first = fakeServer();
    const second = fakeServer();
    await reg.add({ sessionId: "s1", server: first, transport: {} });
    await reg.add({ sessionId: "s1", server: second, transport: {} });

    expect(reg.size).toBe(1);
    expect(first.close).toHaveBeenCalledOnce();
    expect(reg.get("s1")?.server).toBe(second);
  });

  it("reaps only sessions idle past the TTL", async () => {
    const c = clock();
    const reg = createMcpSessionRegistry({ idleTtlMs: 100, now: c.now });
    const stale = fakeServer();
    const fresh = fakeServer();

    await reg.add({ sessionId: "stale", server: stale, transport: {} });
    c.advance(90);
    await reg.add({ sessionId: "fresh", server: fresh, transport: {} });
    c.advance(20); // stale is 110ms idle, fresh is 20ms

    expect(await reg.reapIdle()).toBe(1);
    expect(reg.get("stale")).toBeUndefined();
    expect(reg.get("fresh")).toBeDefined();
    expect(stale.close).toHaveBeenCalledOnce();
    expect(fresh.close).not.toHaveBeenCalled();
  });

  it("touch resets the idle clock so an active session is not reaped", async () => {
    const c = clock();
    const reg = createMcpSessionRegistry({ idleTtlMs: 100, now: c.now });
    await reg.add({ sessionId: "s1", server: fakeServer(), transport: {} });

    c.advance(90);
    reg.touch("s1");
    c.advance(90);

    expect(await reg.reapIdle()).toBe(0);
    expect(reg.get("s1")).toBeDefined();
  });

  it("drops an entry even when its server fails to close", async () => {
    // A server that can't close must not wedge the cap forever.
    const reg = createMcpSessionRegistry();
    const broken: ClosableServer = {
      close: vi.fn(async () => {
        throw new Error("already dead");
      }),
    };
    await reg.add({ sessionId: "s1", server: broken, transport: {} });

    await expect(reg.close("s1")).resolves.toBeUndefined();
    expect(reg.size).toBe(0);
  });

  it("close on an unknown id is a no-op", async () => {
    const reg = createMcpSessionRegistry();
    await expect(reg.close("ghost")).resolves.toBeUndefined();
    expect(reg.size).toBe(0);
  });

  it("closeAll closes every session", async () => {
    const reg = createMcpSessionRegistry();
    const a = fakeServer();
    const b = fakeServer();
    await reg.add({ sessionId: "a", server: a, transport: {} });
    await reg.add({ sessionId: "b", server: b, transport: {} });

    await reg.closeAll();

    expect(reg.size).toBe(0);
    expect(a.close).toHaveBeenCalledOnce();
    expect(b.close).toHaveBeenCalledOnce();
  });

  it("carries the Claude session id through to lookup", async () => {
    // The registry must carry `claudeSessionId` through add → get. (This was
    // written as "Phases 2-4 key event routing off this"; that plan is on hold
    // — MCP 2026-07-28 removed the session this is keyed by, so #438's routing
    // work must not be built on it. See ADR-045's 2026-07-30 amendment.)
    const reg = createMcpSessionRegistry();
    await reg.add({
      sessionId: "s1",
      server: fakeServer(),
      transport: {},
      claudeSessionId: "claude-abc",
    });
    expect(reg.get("s1")?.claudeSessionId).toBe("claude-abc");
  });

  it("tolerates a session with no Claude session id (direct-HTTP config path)", async () => {
    const reg = createMcpSessionRegistry();
    await reg.add({ sessionId: "s1", server: fakeServer(), transport: {} });
    expect(reg.get("s1")?.claudeSessionId).toBeUndefined();
    expect(reg.list()).toHaveLength(1);
  });
});

describe("open SSE streams pin a session against the reaper", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("does not reap an idle session that still holds a stream open", async () => {
    // The bug: `lastSeenAt` only advances on a dispatched request, so a client
    // attached by a live GET stream and simply making no tool calls looked
    // exactly like one that had been SIGKILLed — and got reaped after 30
    // minutes, breaking Claude Desktop's bridge for the rest of the day.
    const c = clock();
    const reg = createMcpSessionRegistry({ idleTtlMs: 1_000, now: c.now });
    await reg.add({ sessionId: "attached", server: fakeServer(), transport: {} });
    await reg.add({ sessionId: "vanished", server: fakeServer(), transport: {} });
    reg.noteStreamOpened("attached");

    c.advance(5_000);
    expect(await reg.reapIdle()).toBe(1);
    expect(reg.get("attached")).toBeDefined();
    expect(reg.get("vanished")).toBeUndefined();
  });

  it("reaps the same session once its stream closes", async () => {
    const c = clock();
    const reg = createMcpSessionRegistry({ idleTtlMs: 1_000, now: c.now });
    const server = fakeServer();
    await reg.add({ sessionId: "s1", server, transport: {} });
    reg.noteStreamOpened("s1");

    c.advance(5_000);
    expect(await reg.reapIdle()).toBe(0);
    reg.noteStreamClosed("s1");
    expect(await reg.reapIdle()).toBe(1);
    expect(server.close).toHaveBeenCalled();
  });

  it("counts streams rather than flagging them", async () => {
    // A client reconnecting its stream can have the new open observed before
    // the old close. A boolean wedges either at false (reaping a live client)
    // or true (leaking the session); a counter survives the interleaving.
    const c = clock();
    const reg = createMcpSessionRegistry({ idleTtlMs: 1_000, now: c.now });
    await reg.add({ sessionId: "s1", server: fakeServer(), transport: {} });
    reg.noteStreamOpened("s1");
    reg.noteStreamOpened("s1");
    reg.noteStreamClosed("s1");

    c.advance(5_000);
    expect(await reg.reapIdle()).toBe(0);
    reg.noteStreamClosed("s1");
    expect(await reg.reapIdle()).toBe(1);
  });

  it("floors the counter at zero so a duplicate close cannot pin a session", async () => {
    const c = clock();
    const reg = createMcpSessionRegistry({ idleTtlMs: 1_000, now: c.now });
    await reg.add({ sessionId: "s1", server: fakeServer(), transport: {} });
    reg.noteStreamClosed("s1");
    reg.noteStreamClosed("s1");
    expect(reg.get("s1")?.openStreams).toBe(0);

    reg.noteStreamOpened("s1");
    reg.noteStreamClosed("s1");
    c.advance(5_000);
    expect(await reg.reapIdle()).toBe(1);
  });

  it("ignores stream notes for an unknown id", async () => {
    const reg = createMcpSessionRegistry();
    expect(() => reg.noteStreamOpened("ghost")).not.toThrow();
    expect(() => reg.noteStreamClosed("ghost")).not.toThrow();
    expect(reg.size).toBe(0);
  });

  it("seeds a fresh entry with no open streams", async () => {
    const reg = createMcpSessionRegistry();
    await reg.add({ sessionId: "s1", server: fakeServer(), transport: {} });
    expect(reg.get("s1")?.openStreams).toBe(0);
  });

  it("re-adding an existing id resets its stream count", async () => {
    // add() replaces rather than stacks, so the new entry must not inherit the
    // old one's pin — the old transport's close will never be observed.
    const reg = createMcpSessionRegistry();
    await reg.add({ sessionId: "s1", server: fakeServer(), transport: {} });
    reg.noteStreamOpened("s1");
    await reg.add({ sessionId: "s1", server: fakeServer(), transport: {} });
    expect(reg.get("s1")?.openStreams).toBe(0);
  });

  it("keeps LRU eviction deliberately pin-blind", async () => {
    // `lastSeenAt` is evidence of *use*; `openStreams` only of *attachment*.
    // Preferring streams would evict a session used a second ago to preserve
    // one idle for 29 minutes. It is also what stops the pin locking a
    // legitimate client out: the capacity-exceeding initialize still evicts
    // rather than being refused, and the bridge's reconnect makes that
    // eviction recoverable. State the pairing, and pin it.
    const c = clock();
    const evicted: string[] = [];
    const reg = createMcpSessionRegistry({
      maxSessions: 2,
      now: c.now,
      onEvicted: (entry, reason) => {
        if (reason === "lru") evicted.push(entry.sessionId);
      },
    });
    await reg.add({ sessionId: "pinned-but-old", server: fakeServer(), transport: {} });
    reg.noteStreamOpened("pinned-but-old");
    c.advance(1_000);
    await reg.add({ sessionId: "recent", server: fakeServer(), transport: {} });
    c.advance(1_000);
    await reg.add({ sessionId: "newcomer", server: fakeServer(), transport: {} });

    expect(evicted).toEqual(["pinned-but-old"]);
    expect(reg.get("recent")).toBeDefined();
  });
});

describe("the cap and a program that opens many connections", () => {
  /** `others` quiet clients with a stream; `storm` newcomers named "hermes".
   *  A closed client comes straight back, as real ones do. */
  async function weather(others: string[], storm: number, maxSessions: number) {
    const c = clock();
    const closed: string[] = [];
    let returning: string[] = [];
    const reg = createMcpSessionRegistry({
      maxSessions,
      now: c.now,
      onEvicted: (e, reason) => {
        if (reason !== "lru" || e.clientName === "hermes") return;
        closed.push(e.clientName ?? "?");
        returning.push(e.clientName ?? "?");
      },
    });
    let n = 0;
    const connect = async (clientName: string) => {
      c.advance(1);
      const sessionId = `${clientName}-${n++}`;
      await reg.add({ sessionId, server: fakeServer(), transport: {}, clientName });
      reg.noteStreamOpened(sessionId);
    };
    for (const name of others) await connect(name);
    for (let i = 0; i < storm; i++) {
      await connect("hermes");
      const back = returning;
      returning = [];
      for (const name of back) await connect(name);
    }
    expect(reg.size).toBeLessThanOrEqual(maxSessions);
    return closed;
  }

  it("closes that program's own connections, not the quiet clients'", async () => {
    const claude = (count: number) => Array.from({ length: count }, () => "claude-code");
    expect(await weather(["claude-ai", ...claude(2)], 200, 16)).toEqual([]);
    // The others hold half the slots, so the program never holds more than half.
    expect(await weather(["claude-ai", "cursor", ...claude(6)], 200, 16)).toEqual([]);
  });

  it("closes nobody at the default cap while a program holds dozens", async () => {
    const reg = createMcpSessionRegistry();
    await reg.add({ sessionId: "desktop", server: fakeServer(), transport: {}, clientName: "a" });
    for (let i = 0; i < 60; i++) {
      const sessionId = `h-${i}`;
      await reg.add({ sessionId, server: fakeServer(), transport: {}, clientName: "hermes" });
    }
    expect(reg.size).toBe(61);
  });

  it("takes a connection whose client has gone before any live one", async () => {
    const c = clock();
    const reg = createMcpSessionRegistry({ maxSessions: 3, now: c.now });
    const add = (sessionId: string, clientName: string) =>
      reg.add({ sessionId, server: fakeServer(), transport: {}, clientName });
    await add("gone", "cursor");
    c.advance(LIVE_RECENT_MS);
    await add("a", "claude-code");
    await add("b", "claude-code");
    await add("c", "claude-code");
    expect(reg.list().map((e) => e.sessionId)).toEqual(["a", "b", "c"]);
  });

  it("takes a connection whose client has gone even when an older one is still open", async () => {
    const c = clock();
    const reg = createMcpSessionRegistry({ maxSessions: 3, now: c.now });
    const add = (sessionId: string, clientName: string) =>
      reg.add({ sessionId, server: fakeServer(), transport: {}, clientName });
    await add("open", "claude-code");
    reg.noteStreamOpened("open");
    c.advance(1);
    await add("gone", "cursor");
    c.advance(LIVE_RECENT_MS);
    await add("a", "hermes");
    await add("b", "hermes");
    expect(reg.list().map((e) => e.sessionId)).toEqual(["open", "a", "b"]);
  });

  it("falls back to the least recently used when no client holds more than another", async () => {
    const c = clock();
    const reg = createMcpSessionRegistry({ maxSessions: 3, now: c.now });
    for (const name of ["x", "y", "z", "new"]) {
      c.advance(1);
      await reg.add({ sessionId: name, server: fakeServer(), transport: {}, clientName: name });
    }
    expect(reg.list().map((e) => e.sessionId)).toEqual(["y", "z", "new"]);
  });
});

describe("the cap and the agent Tandem runs", () => {
  const isOwnAgent = (e: { acpSpawn?: number }) => e.acpSpawn !== undefined;

  it("spares the agent's quiet connection however many newer ones arrive", async () => {
    const c = clock();
    const reg = createMcpSessionRegistry({ maxSessions: 4, now: c.now, isOwnAgent });
    await reg.add({ sessionId: "agent", server: fakeServer(), transport: {}, acpSpawn: 1 });
    for (let i = 0; i < 20; i++) {
      c.advance(1);
      await reg.add({ sessionId: `other-${i}`, server: fakeServer(), transport: {} });
    }
    expect(reg.list().map((e) => e.sessionId)).toEqual([
      "agent",
      "other-17",
      "other-18",
      "other-19",
    ]);
  });

  it("spares at most half the slots, and keeps to the cap when every entry is the agent's", async () => {
    const c = clock();
    const reg = createMcpSessionRegistry({ maxSessions: 4, now: c.now, isOwnAgent });
    for (let i = 0; i < 6; i++) {
      c.advance(1);
      await reg.add({ sessionId: `own-${i}`, server: fakeServer(), transport: {}, acpSpawn: 1 });
    }
    expect(reg.size).toBe(4);
    for (let i = 0; i < 6; i++) {
      c.advance(1);
      await reg.add({ sessionId: `other-${i}`, server: fakeServer(), transport: {} });
    }
    expect(reg.list().map((e) => e.sessionId)).toEqual(["own-4", "own-5", "other-4", "other-5"]);
  });
});

describe("countDistinctClients", () => {
  it("counts entries sharing a Claude session id once, case-insensitively", () => {
    expect(
      countDistinctClients([{ claudeSessionId: "abc-DEF" }, { claudeSessionId: "ABC-def" }]),
    ).toBe(1);
  });

  it("counts every entry without a Claude session id", () => {
    expect(countDistinctClients([{}, {}])).toBe(2);
  });

  it("adds distinct ids and anonymous entries together", () => {
    expect(
      countDistinctClients([
        { claudeSessionId: "a" },
        { claudeSessionId: "a" },
        { claudeSessionId: "b" },
        {},
      ]),
    ).toBe(3);
  });

  it("is zero for an empty registry", () => {
    expect(countDistinctClients([])).toBe(0);
  });
});

describe("hasLiveEntryFor", () => {
  const ID = "11111111-1111-4111-8111-111111111111";
  const SPAWN = 5_000;
  const live = { claudeSessionId: ID, createdAt: SPAWN + 10, openStreams: 1 };

  it("matches a live entry opened after the spawn", () => {
    expect(hasLiveEntryFor([live], ID, SPAWN)).toBe(true);
  });

  it("matches an entry opened exactly at the spawn", () => {
    expect(hasLiveEntryFor([{ ...live, createdAt: SPAWN }], ID, SPAWN)).toBe(true);
  });

  // The previous child, resumed under the same UUID, whose bridge never sent
  // DELETE: its entry lingers until reaped and must not turn the new child green.
  it("ignores the same id from before the spawn, even with a stream open", () => {
    expect(hasLiveEntryFor([{ ...live, createdAt: SPAWN - 1 }], ID, SPAWN)).toBe(false);
  });

  it("ignores an entry whose stream has closed", () => {
    expect(hasLiveEntryFor([{ ...live, openStreams: 0 }], ID, SPAWN)).toBe(false);
  });

  it("ignores other ids and anonymous entries", () => {
    expect(
      hasLiveEntryFor(
        [
          { ...live, claudeSessionId: "22222222-2222-4222-8222-222222222222" },
          { createdAt: SPAWN + 10, openStreams: 1 },
        ],
        ID,
        SPAWN,
      ),
    ).toBe(false);
  });

  it("compares ids case-insensitively", () => {
    expect(hasLiveEntryFor([{ ...live, claudeSessionId: ID.toUpperCase() }], ID, SPAWN)).toBe(true);
  });
});

describe("isLiveEntry", () => {
  const NOW = 1_000_000;

  it("is live while a stream is open, however long since the last request", () => {
    expect(isLiveEntry({ openStreams: 1, lastSeenAt: NOW - 10 * LIVE_RECENT_MS }, NOW)).toBe(true);
  });

  it("is live with no stream while a request started recently", () => {
    expect(isLiveEntry({ openStreams: 0, lastSeenAt: NOW - LIVE_RECENT_MS + 1 }, NOW)).toBe(true);
  });

  // The ghost: a client that exited without DELETE closes its stream and stops
  // making requests, but the reaper keeps the entry for up to ~35 min.
  it("is not live with no stream once the recent window has passed", () => {
    expect(isLiveEntry({ openStreams: 0, lastSeenAt: NOW - LIVE_RECENT_MS }, NOW)).toBe(false);
  });
});

describe("readClientName (#2199)", () => {
  const init = (name: unknown) => ({ params: { clientInfo: { name } } });

  it("reads a printable clientInfo name", () => {
    expect(readClientName(init("claude-ai"))).toBe("claude-ai");
  });

  it.each([
    ["absent", {}],
    ["not a string", init(42)],
    ["empty", init("")],
    ["over 64", init("x".repeat(65))],
    ["a newline (log forging)", init("claude-ai\n[Tandem] forged line")],
    ["an ANSI escape", init("\u001b[31mred")],
    ["a C1 control", init("a\u009bb")],
    ["null", null],
  ])("drops %s, rather than trimming it", (_l, body) => {
    expect(readClientName(body)).toBeUndefined();
  });
});

describe("hasLiveEntryOtherThan (#2196)", () => {
  const OWN = "11111111-1111-4111-8111-111111111111";
  const OTHER = "22222222-2222-4222-8222-222222222222";
  const NOW = 100_000;
  const streaming = { openStreams: 1, lastSeenAt: 0 };
  const recent = { openStreams: 0, lastSeenAt: NOW - 1_000 };
  const stale = { openStreams: 0, lastSeenAt: NOW - LIVE_RECENT_MS - 1 };

  it("an empty registry has no other AI", () => {
    expect(hasLiveEntryOtherThan([], new Set([OWN]), NOW)).toBe(false);
    const mine = (id: string): boolean => id === OWN;
    expect(hasLiveEntryOtherThan([{ claudeSessionId: OWN, ...recent }], mine, NOW)).toBe(false);
    expect(hasLiveEntryOtherThan([{ claudeSessionId: OTHER, ...recent }], mine, NOW)).toBe(true);
  });

  it("Tandem's own just-stopped child, still live-looking, is not another AI — case-folded", () => {
    expect(hasLiveEntryOtherThan([{ claudeSessionId: OWN, ...recent }], new Set([OWN]), NOW)).toBe(
      false,
    );
    expect(
      hasLiveEntryOtherThan(
        [{ claudeSessionId: OWN.toUpperCase(), ...streaming }],
        new Set([OWN]),
        NOW,
      ),
    ).toBe(false);
  });

  it("a live entry from a different Claude session is another AI", () => {
    expect(
      hasLiveEntryOtherThan([{ claudeSessionId: OTHER, ...streaming }], new Set([OWN]), NOW),
    ).toBe(true);
    expect(
      hasLiveEntryOtherThan([{ claudeSessionId: OTHER, ...recent }], new Set([OWN]), NOW),
    ).toBe(true);
  });

  it("a live entry with no Claude session id is someone else", () => {
    expect(
      hasLiveEntryOtherThan([{ claudeSessionId: undefined, ...recent }], new Set([OWN]), NOW),
    ).toBe(true);
  });

  it("Claude Desktop (no push, so it does not answer the chat) is not another AI (#2199)", () => {
    expect(
      hasLiveEntryOtherThan(
        [{ claudeSessionId: undefined, clientName: CLAUDE_DESKTOP_CLIENT_NAME, ...streaming }],
        new Set([OWN]),
        NOW,
      ),
    ).toBe(false);
    // Beside a live client of any other name, that one still counts.
    expect(
      hasLiveEntryOtherThan(
        [
          { claudeSessionId: undefined, clientName: CLAUDE_DESKTOP_CLIENT_NAME, ...streaming },
          { claudeSessionId: OTHER, clientName: "claude-code", ...recent },
        ],
        new Set([OWN]),
        NOW,
      ),
    ).toBe(true);
  });

  it("a stale entry is nobody", () => {
    expect(hasLiveEntryOtherThan([{ claudeSessionId: OTHER, ...stale }], new Set([OWN]), NOW)).toBe(
      false,
    );
  });

  it("before the first spawn there is no own id, so every live entry counts", () => {
    expect(
      hasLiveEntryOtherThan([{ claudeSessionId: OWN, ...recent }], new Set<string>(), NOW),
    ).toBe(true);
  });
  it("every own id is excluded — a start-fresh's replaced child is not another AI", () => {
    const entries = [
      { claudeSessionId: OWN, ...recent },
      { claudeSessionId: OTHER, ...recent },
    ];
    expect(hasLiveEntryOtherThan(entries, new Set([OWN]), NOW)).toBe(true);
    expect(hasLiveEntryOtherThan(entries, new Set([OWN, OTHER]), NOW)).toBe(false);
  });
});

describe("onRemoved: the synchronous removal hook (#2358)", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("fires the moment an entry leaves the map, before its server's close resolves", async () => {
    let releaseClose: () => void = () => {};
    const hanging = { close: vi.fn(() => new Promise<void>((r) => (releaseClose = r))) };
    const removed: string[] = [];
    const reg = createMcpSessionRegistry({
      onRemoved: (entry) =>
        removed.push(`${entry.sessionId}:${reg.get(entry.sessionId) ? "in" : "out"}`),
    });
    await reg.add({ sessionId: "s1", server: hanging, transport: null });
    const closing = reg.close("s1");
    // close() is still awaiting the server, and the hook has already run —
    // with the entry already gone from the map.
    expect(removed).toEqual(["s1:out"]);
    releaseClose();
    await closing;
  });

  it("a throwing hook never stops close, LRU eviction, reaping or closeAll", async () => {
    const c = clock();
    const reg = createMcpSessionRegistry({
      maxSessions: 1,
      idleTtlMs: 10,
      now: c.now,
      onRemoved: () => {
        throw new Error("hook failed");
      },
    });
    const a = fakeServer();
    const b = fakeServer();
    const d = fakeServer();
    await reg.add({ sessionId: "a", server: a, transport: null });
    await expect(reg.add({ sessionId: "b", server: b, transport: null })).resolves.toBeUndefined();
    expect(a.close).toHaveBeenCalledOnce(); // evicted LRU, closed anyway
    c.advance(100);
    await expect(reg.reapIdle()).resolves.toBe(1);
    expect(b.close).toHaveBeenCalledOnce();
    await reg.add({ sessionId: "d", server: d, transport: null });
    await expect(reg.close("d")).resolves.toBeUndefined();
    expect(d.close).toHaveBeenCalledOnce();
    await reg.add({ sessionId: "e", server: fakeServer(), transport: null });
    await expect(reg.closeAll()).resolves.toBeUndefined();
    expect(reg.size).toBe(0);
  });
});
