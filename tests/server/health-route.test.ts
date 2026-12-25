/**
 * `/health`'s loopback gate, tested against a genuine non-loopback request.
 *
 * This replaces a source-text assertion in `server-security-invariants.test.ts`
 * that could not fail. It sliced the handler's source from the
 * `if (isLoopback(req.socket.remoteAddress))` line to `res.json(body)` and
 * asserted both gated fields appeared inside that window — but the window
 * contains the block's own closing brace, so hoisting a field OUT of the gate
 * still matched. It gave assurance about a regression it could not detect.
 *
 * The handler is a factory precisely so the gate can be driven directly. The
 * file-level constraint that motivated the source scan ("vitest always connects
 * from 127.0.0.1") is about `fetch`, not about calling a handler.
 */

import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DeliveryState } from "../../src/server/events/delivery-state.js";
import { makeHealthHandler } from "../../src/server/mcp/routes/health.js";

function makeMockRes() {
  const mock = {
    _body: null as Record<string, unknown> | null,
    // Recorded, not ignored: the shutdown case below asserts the handler never
    // downgrades the status CODE (which the Tauri shell reads as "gone").
    _status: undefined as number | undefined,
    status(code: number) {
      mock._status = code;
      return mock;
    },
    json(body: Record<string, unknown>) {
      mock._body = body;
    },
  };
  return mock;
}

function makeMockReq(remoteAddress: string | undefined) {
  return { socket: { remoteAddress } };
}

const DELIVERY = {
  pollCount: 7,
  forwardCount: 4,
  state: "polled" as const,
  latencyMs: 9_000,
  waitingMs: null,
  sincePollMs: 1_200,
};

const seenCounts: number[] = [];
let shuttingDown = false;
let sessionCount = 2;
const DEPS = {
  version: "0.0.0-test",
  hasSession: () => true,
  sessionCount: () => sessionCount,
  getSubscriberCount: () => 3,
  getPushLiveness: () => ({ lastEventAt: 1_700_000_000_000, eventCount: 42 }),
  getDeliveryState: (externalConsumerCount: number) => {
    seenCounts.push(externalConsumerCount);
    return DELIVERY;
  },
  aiRefused: () => false,
  isShuttingDown: () => shuttingDown,
};

/**
 * The public field set, enumerated. Every OTHER key the handler can emit is
 * gated, so asserting equality here catches a new gated field hoisted out of
 * the `isLoopback` block — which naming the gated fields one by one cannot,
 * since a test that lists `hasSession` and `push` stays green forever no matter
 * what is added beside them.
 */
const PUBLIC_KEYS = ["app", "status", "transport", "version"];

function callWith(remoteAddress: string | undefined): Record<string, unknown> {
  const res = makeMockRes();
  // biome-ignore lint/suspicious/noExplicitAny: minimal Express req/res doubles
  makeHealthHandler(DEPS)(makeMockReq(remoteAddress) as any, res as any, (() => {}) as any);
  if (!res._body) throw new Error("handler did not respond");
  return res._body;
}

describe("GET /health — loopback gate", () => {
  it("returns public fields to every caller", () => {
    for (const addr of ["127.0.0.1", "192.168.1.100"]) {
      const body = callWith(addr);
      expect(body.status).toBe("ok");
      expect(body.version).toBe("0.0.0-test");
      expect(body.transport).toBe("http");
    }
  });

  it("includes hasSession, sessionCount, push and delivery for a loopback caller", () => {
    const body = callWith("127.0.0.1");
    expect(body.hasSession).toBe(true);
    expect(body.sessionCount).toBe(2);
    expect(body.push).toEqual({
      subscribers: 3,
      lastEventAt: 1_700_000_000_000,
      eventCount: 42,
    });
    expect(body.delivery).toEqual(DELIVERY);
  });

  // #1812: the Tauri shell compares this against the child it spawned, so a
  // 2xx from a previous process still holding the port stops reading as "our
  // sidecar is healthy". Loopback-only like every other identity signal here —
  // the absent half is what kills hoisting the field out of the gate.
  it("reports the process pid to a loopback caller and to nobody else", () => {
    expect(callWith("127.0.0.1").pid).toBe(process.pid);
    expect(callWith("203.0.113.5").pid).toBeUndefined();
  });

  // The assertion the old source scan could not make, in the form that also
  // covers fields nobody has written yet. `delivery` is the case that motivated
  // widening it: its counters trace when a human's messages arrive and whether
  // anyone answers, so it is the most sensitive field on the route, not the least.
  // The two are separate reads on purpose: `hasSession` includes a leftover
  // session, `sessionCount` only live ones, so "true beside 0" must pass through.
  it("reports a leftover-only registry as hasSession true with a zero count", () => {
    sessionCount = 0;
    try {
      const body = callWith("127.0.0.1");
      expect(body.hasSession).toBe(true);
      expect(body.sessionCount).toBe(0);
    } finally {
      sessionCount = 2;
    }
  });

  it("emits ONLY the public fields to a non-loopback caller", () => {
    expect(Object.keys(callWith("192.168.1.100")).sort()).toEqual(PUBLIC_KEYS);
  });

  it("fails closed when the socket has no remote address", () => {
    expect(Object.keys(callWith(undefined)).sort()).toEqual(PUBLIC_KEYS);
  });

  // A document id is not opaque — docIdFromPath is `<basename-slug>-<hash>`, so
  // retaining one would put a filename in every /health response. The liveness
  // struct deliberately carries only counters; this pins that it stays that way.
  it("exposes no document identifier in the push payload", () => {
    const body = callWith("127.0.0.1");
    const push = body.push as Record<string, unknown>;
    expect(Object.keys(push).sort()).toEqual(["eventCount", "lastEventAt", "subscribers"]);
  });

  // Same rule for the join, and it needs saying separately: `delivery` is
  // derived from real user messages, so the tempting next field is "what was
  // waiting" — a document id, an annotation id, a text snippet. Counters and
  // timestamps only.
  it("exposes only counters and timestamps in the delivery payload", () => {
    const delivery = callWith("127.0.0.1").delivery as Record<string, unknown>;
    for (const [key, value] of Object.entries(delivery)) {
      expect(
        value === null || typeof value === "number" || typeof value === "string",
        `delivery.${key} must be a scalar, got ${typeof value}`,
      ).toBe(true);
    }
    expect(Object.keys(delivery).sort()).toEqual([
      "forwardCount",
      "latencyMs",
      "pollCount",
      "sincePollMs",
      "state",
      "waitingMs",
    ]);
  });

  // The contradiction this route could otherwise emit: `push.subscribers: 0`
  // beside `delivery.state: "awaiting-poll"` with waitingMs climbing for days.
  // Both must come from ONE read of the count, so they cannot disagree within a
  // single response.
  it("feeds the SAME subscriber count into push and into the join", () => {
    seenCounts.length = 0;
    const body = callWith("127.0.0.1");
    const push = body.push as Record<string, unknown>;
    expect(seenCounts).toEqual([push.subscribers]);
  });
});

/**
 * #1758 review — a Tandem that is shutting down must not probe as live.
 *
 * `shutdown()` closes the HTTP listener LAST, after up to ~7s of flushing, so
 * for that whole window `/health` answered `status: "ok"` with a real `pid`.
 * `probeTandemInstance` read that as a live instance and the REPLACEMENT
 * process exited 1 — Ctrl-C and re-run within a few seconds, or any wrapper
 * that SIGTERMs then respawns.
 */
describe("GET /health — shutdown state", () => {
  afterEach(() => {
    shuttingDown = false;
  });

  it("reports status ok while running", () => {
    expect(callWith("127.0.0.1").status).toBe("ok");
  });

  it("reports status shutting-down once shutdown has begun", () => {
    shuttingDown = true;
    for (const addr of ["127.0.0.1", "192.168.1.100"]) {
      expect(callWith(addr).status).toBe("shutting-down");
    }
  });

  /**
   * The status CODE must stay 2xx. The Tauri shell's `wait_for_server_gone`
   * treats any non-2xx as "the sidecar has exited" and then hard-kills the
   * child, so a 503 here would truncate the very flush the graceful stop
   * exists to perform. See `src/server/shutdown-state.ts`.
   */
  it("keeps the response a 200 while shutting down", () => {
    shuttingDown = true;
    const res = makeMockRes();
    // biome-ignore lint/suspicious/noExplicitAny: minimal Express req/res doubles
    makeHealthHandler(DEPS)(makeMockReq("127.0.0.1") as any, res as any, (() => {}) as any);
    expect(res._status ?? 200).toBe(200);
  });

  /**
   * The join with `probeTandemInstance`: the probe's `status !== "ok"` guard is
   * what turns this field into "do not refuse your own replacement". Asserted
   * against the real predicate's source rather than restating the string, so a
   * rename on either side fails here.
   */
  it("emits a status the startup probe rejects", () => {
    shuttingDown = true;
    const status = callWith("127.0.0.1").status;
    expect(status).not.toBe("ok");
    const probeSource = readFileSync(
      new URL("../../src/server/platform.ts", import.meta.url),
      "utf8",
    );
    expect(probeSource).toContain('if (record.status !== "ok") return null;');
  });
});

/**
 * #1521: while Tandem refuses the AI, an outstanding forward is reported as
 * `license-refused`, not as a stall or a detach. The refusal is read only for a
 * loopback caller — it costs a licence-file read and a signature check, and a
 * LAN caller is never sent `delivery`.
 */
describe("GET /health — delivery under a licence refusal (#1521)", () => {
  const OUTSTANDING = {
    pollCount: 1,
    forwardCount: 2,
    state: "awaiting-poll" as const,
    latencyMs: null,
    waitingMs: 90_000,
    sincePollMs: 120_000,
  };

  function call(
    remoteAddress: string,
    aiRefused: () => boolean,
    state = OUTSTANDING as DeliveryState,
  ): Record<string, unknown> {
    const res = makeMockRes();
    makeHealthHandler({ ...DEPS, getDeliveryState: () => state, aiRefused })(
      // biome-ignore lint/suspicious/noExplicitAny: minimal Express req/res doubles
      makeMockReq(remoteAddress) as any,
      // biome-ignore lint/suspicious/noExplicitAny: minimal Express req/res doubles
      res as any,
      // biome-ignore lint/suspicious/noExplicitAny: minimal Express req/res doubles
      (() => {}) as any,
    );
    if (!res._body) throw new Error("handler did not respond");
    return res._body;
  }

  it("reads license-refused with no clock while refused", () => {
    const delivery = call("127.0.0.1", () => true).delivery as Record<string, unknown>;
    expect(delivery.state).toBe("license-refused");
    expect(delivery.waitingMs).toBeNull();
    expect(delivery.latencyMs).toBeNull();
  });

  it("the twin: not refused, the forward still reads awaiting-poll", () => {
    const delivery = call("127.0.0.1", () => false).delivery as Record<string, unknown>;
    expect(delivery.state).toBe("awaiting-poll");
    expect(delivery.waitingMs).toBe(90_000);
  });

  it("a loopback poll with nothing outstanding never pays for the refusal read", () => {
    const aiRefused = vi.fn(() => true);
    const idle = { ...OUTSTANDING, state: "idle" as const, waitingMs: null };
    const delivery = call("127.0.0.1", aiRefused, idle).delivery as Record<string, unknown>;
    expect(delivery.state).toBe("idle");
    expect(aiRefused).not.toHaveBeenCalled();
  });

  it("a LAN caller gets no delivery and never pays for the refusal read", () => {
    const aiRefused = vi.fn(() => true);
    const body = call("192.168.1.100", aiRefused);
    expect(body).not.toHaveProperty("delivery");
    expect(aiRefused).not.toHaveBeenCalled();
  });
});

/**
 * #2358 PR 3b-2e2 — the stall banner's two flag-on facts (the owner's
 * 2026-11-17 answer 3, "Hide while starting, then reword"). `keyed: true`
 * whenever rounds are keyed; `tandemClaudeWoken: true` only while a round
 * waits and Tandem's Claude was woken at or after it opened. A dark server
 * (the dep absent or false) sends `getDeliveryState`'s object exactly.
 */
describe("GET /health — the stall banner's flag-on facts (#2358 PR 3b-2e2)", () => {
  const NOW = 1_800_000_000_000;
  const WAITING = {
    pollCount: 1,
    forwardCount: 2,
    state: "awaiting-poll" as const,
    latencyMs: null,
    waitingMs: 150_000,
    sincePollMs: 160_000,
  };
  /** When the oldest waiting round opened, by this read's clock. */
  const OPENED = NOW - WAITING.waitingMs;

  afterEach(() => {
    vi.useRealTimers();
  });

  function delivery(
    extra: {
      deliveryRoundsKeyed?: () => boolean;
      tandemClaudeWokenAt?: () => number | null;
    },
    state: DeliveryState = WAITING,
    remoteAddress = "127.0.0.1",
  ): Record<string, unknown> | undefined {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const res = makeMockRes();
    makeHealthHandler({ ...DEPS, getDeliveryState: () => state, ...extra })(
      // biome-ignore lint/suspicious/noExplicitAny: minimal Express req/res doubles
      makeMockReq(remoteAddress) as any,
      // biome-ignore lint/suspicious/noExplicitAny: minimal Express req/res doubles
      res as any,
      // biome-ignore lint/suspicious/noExplicitAny: minimal Express req/res doubles
      (() => {}) as any,
    );
    if (!res._body) throw new Error("handler did not respond");
    return res._body.delivery as Record<string, unknown> | undefined;
  }

  it("dark (no dep, or the dep answers false): the object is getDeliveryState's, exactly", () => {
    const woken = vi.fn(() => NOW);
    expect(delivery({})).toEqual(WAITING);
    expect(delivery({ deliveryRoundsKeyed: () => false, tandemClaudeWokenAt: woken })).toEqual(
      WAITING,
    );
    expect(woken).not.toHaveBeenCalled();
  });

  it("keyed: `keyed: true`, and no woken fact while Tandem's Claude has no turn", () => {
    expect(delivery({ deliveryRoundsKeyed: () => true, tandemClaudeWokenAt: () => null })).toEqual({
      ...WAITING,
      keyed: true,
    });
    expect(delivery({ deliveryRoundsKeyed: () => true })).toEqual({ ...WAITING, keyed: true });
  });

  it("keyed: woken at or after the oldest round opened reads `tandemClaudeWoken: true`", () => {
    for (const at of [OPENED, OPENED + 1, NOW]) {
      expect(delivery({ deliveryRoundsKeyed: () => true, tandemClaudeWokenAt: () => at })).toEqual({
        ...WAITING,
        keyed: true,
        tandemClaudeWoken: true,
      });
    }
  });

  it("keyed: a turn written before the oldest round opened is not a wake for it", () => {
    expect(
      delivery({ deliveryRoundsKeyed: () => true, tandemClaudeWokenAt: () => OPENED - 1 }),
    ).toEqual({ ...WAITING, keyed: true });
  });

  it("keyed: nothing waiting, the woken fact is never asked", () => {
    const woken = vi.fn(() => NOW);
    const polled = { ...WAITING, state: "polled" as const, waitingMs: null, latencyMs: 4_000 };
    expect(
      delivery({ deliveryRoundsKeyed: () => true, tandemClaudeWokenAt: woken }, polled),
    ).toEqual({ ...polled, keyed: true });
    const detached = { ...WAITING, state: "consumer-detached" as const, waitingMs: null };
    expect(
      delivery({ deliveryRoundsKeyed: () => true, tandemClaudeWokenAt: woken }, detached),
    ).toEqual({ ...detached, keyed: true });
    expect(woken).not.toHaveBeenCalled();
  });

  it("keyed: only `awaiting-poll` is a wait to compare against, even beside a clock", () => {
    // Defensive: no state but `awaiting-poll` carries a `waitingMs` today. A
    // state that ever did (a new one, or a detached round keeping its clock)
    // must not read as woken for it.
    const woken = vi.fn(() => NOW);
    const detached = { ...WAITING, state: "consumer-detached" as const };
    expect(
      delivery({ deliveryRoundsKeyed: () => true, tandemClaudeWokenAt: woken }, detached),
    ).toEqual({ ...detached, keyed: true });
    expect(woken).not.toHaveBeenCalled();
  });

  it("a throwing dep reads as dark (keyed) or not woken (the woken fact)", () => {
    expect(
      delivery({
        deliveryRoundsKeyed: () => {
          throw new Error("boom");
        },
      }),
    ).toEqual(WAITING);
    expect(
      delivery({
        deliveryRoundsKeyed: () => true,
        tandemClaudeWokenAt: () => {
          throw new Error("boom");
        },
      }),
    ).toEqual({ ...WAITING, keyed: true });
  });

  it("a LAN caller gets neither, and neither dep is asked", () => {
    const keyed = vi.fn(() => true);
    const woken = vi.fn(() => NOW);
    expect(
      delivery(
        { deliveryRoundsKeyed: keyed, tandemClaudeWokenAt: woken },
        WAITING,
        "192.168.1.100",
      ),
    ).toBeUndefined();
    expect(keyed).not.toHaveBeenCalled();
    expect(woken).not.toHaveBeenCalled();
  });
});
