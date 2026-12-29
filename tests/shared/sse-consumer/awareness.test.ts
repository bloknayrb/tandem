/**
 * What the shared consumer tells the server about its own state: the "Claude is
 * processing" indicator, and a mode that survives a failing `/api/mode`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ControllableStream,
  createFetchStub,
  installConsumerFakeTimers,
  sseFrame,
  sseResponse,
} from "../../helpers/fetch-harness.js";
import {
  connectAndStream,
  deliveredTypes,
  getCachedMode,
  getModeSync,
  resetConsumerHost,
} from "../../helpers/sse-consumer-host.js";

describe("mode is stale-preserving across /api/mode failure", () => {
  let stub: ReturnType<typeof createFetchStub>;
  let stream: ControllableStream;
  let modeShouldFail: boolean;

  beforeEach(() => {
    installConsumerFakeTimers();
    stub = createFetchStub();
    stub.install();
    stream = new ControllableStream();
    modeShouldFail = false;
    stub.on("/api/events", () => sseResponse(stream));
    // First call succeeds with "tandem"; once modeShouldFail flips, /api/mode
    // hard-fails. The directive: a transient failure must NOT flip the mode.
    stub.on("/api/mode", () => {
      if (modeShouldFail) throw new Error("ECONNREFUSED");
      return new Response(JSON.stringify({ mode: "tandem" }), { status: 200 });
    });
    stub.on("/api/channel-awareness", () => new Response("", { status: 200 }));
    resetConsumerHost();
  });

  afterEach(() => {
    stub.restore();
    vi.useRealTimers();
  });

  it("keeps delivering non-chat events after /api/mode starts failing (mode stays 'tandem', NOT flipped to solo)", async () => {
    // Observe the real mode "tandem" first.
    await getCachedMode();
    expect(getModeSync()).toBe("tandem");

    const promise = connectAndStream(undefined, () => {});

    // /api/mode now fails on every subsequent fetch. The background
    // refresh on the non-chat hot path will fail repeatedly.
    modeShouldFail = true;

    // Push a non-chat event past the mode-cache TTL so refreshMode fires.
    await vi.advanceTimersByTimeAsync(2_500);
    stream.push(
      sseFrame(
        {
          id: "evt_ann",
          type: "annotation:created",
          timestamp: 1,
          payload: { annotationId: "a1", fileName: "x.md" },
        },
        "evt_ann",
      ),
    );
    await vi.advanceTimersByTimeAsync(50);

    // Mode preserved as "tandem" — the non-chat event was NOT suppressed.
    expect(deliveredTypes()).toEqual(["annotation:created"]);
    expect(getModeSync()).toBe("tandem");

    stream.end();
    await promise.catch(() => {});
    expect(getModeSync()).toBe("tandem"); // never flipped to "solo"/default
  });
});

describe("awareness POSTs", () => {
  let stub: ReturnType<typeof createFetchStub>;
  let stream: ControllableStream;
  let awarenessCalls: Array<{ documentId: string | null; status: string; active: boolean }>;

  beforeEach(() => {
    installConsumerFakeTimers();
    stub = createFetchStub();
    stub.install();
    stream = new ControllableStream();
    awarenessCalls = [];
    stub.on("/api/events", () => sseResponse(stream));
    stub.on("/api/mode", () => new Response(JSON.stringify({ mode: "tandem" }), { status: 200 }));
    stub.on("/api/channel-awareness", (_url, init) => {
      awarenessCalls.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response("", { status: 200 });
    });
    resetConsumerHost();
  });

  afterEach(() => {
    stub.restore();
    vi.useRealTimers();
  });

  it("debounces awareness: a burst of events yields a single active=true POST", async () => {
    const promise = connectAndStream(undefined, () => {});

    for (let i = 0; i < 3; i++) {
      stream.push(
        sseFrame(
          {
            id: `evt_${i}`,
            type: "chat:message",
            timestamp: i,
            documentId: "doc-x",
            payload: { messageId: `m${i}`, text: "x", replyTo: null, anchor: null },
          },
          `evt_${i}`,
        ),
      );
      await vi.advanceTimersByTimeAsync(50);
    }
    await vi.advanceTimersByTimeAsync(700);

    const active = awarenessCalls.filter((c) => c.active === true);
    expect(active.length).toBe(1);
    expect(active[0]!.status).toMatch(/processing/);
    expect(active[0]!.documentId).toBe("doc-x");

    stream.end();
    await promise.catch(() => {});
  });

  it("auto-clears awareness after AWARENESS_CLEAR_MS (idle/active=false)", async () => {
    const promise = connectAndStream(undefined, () => {});

    stream.push(
      sseFrame(
        {
          id: "evt_1",
          type: "chat:message",
          timestamp: 1,
          documentId: "doc-x",
          payload: { messageId: "m1", text: "x", replyTo: null, anchor: null },
        },
        "evt_1",
      ),
    );
    await vi.advanceTimersByTimeAsync(600); // past debounce
    expect(awarenessCalls.some((c) => c.active === true)).toBe(true);

    await vi.advanceTimersByTimeAsync(3_500); // past auto-clear
    const idle = awarenessCalls.filter((c) => c.active === false);
    expect(idle.length).toBeGreaterThanOrEqual(1);
    expect(idle[0]!.status).toBe("idle");
    expect(idle[0]!.documentId).toBe("doc-x");

    stream.end();
    await promise.catch(() => {});
  });

  it.each([
    ["a pending update", 100, 0],
    ["a pending clear", 600, 1],
  ])("drops %s when the stream ends", async (_name, wait, posted) => {
    const promise = connectAndStream(undefined, () => {});
    stream.push(
      sseFrame(
        {
          id: "evt_1",
          type: "chat:message",
          timestamp: 1,
          documentId: "doc-x",
          payload: { messageId: "m1", text: "x", replyTo: null, anchor: null },
        },
        "evt_1",
      ),
    );
    await vi.advanceTimersByTimeAsync(wait);
    stream.end();
    await promise.catch(() => {});
    await vi.advanceTimersByTimeAsync(10_000);
    expect(awarenessCalls).toHaveLength(posted);
  });
});
