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
  resetConsumerHost,
} from "../../helpers/sse-consumer-host.js";

describe("solo-mode event filtering", () => {
  let stub: ReturnType<typeof createFetchStub>;
  let stream: ControllableStream;

  beforeEach(() => {
    installConsumerFakeTimers();
    stub = createFetchStub();
    stub.install();
    stream = new ControllableStream();
    stub.on("/api/events", () => sseResponse(stream));
    stub.on("/api/channel-awareness", () => new Response("", { status: 200 }));
    resetConsumerHost();
  });
  afterEach(() => {
    stub.restore();
    vi.useRealTimers();
  });

  it("suppresses non-chat events when mode is solo, still advancing the event id", async () => {
    stub.on("/api/mode", () => new Response(JSON.stringify({ mode: "solo" }), { status: 200 }));
    const onEventId = vi.fn();
    const promise = connectAndStream(undefined, onEventId, () => {});

    // Pre-warm the mode cache so getModeSync() sees "solo" when the hot path
    // checks it. The hot path now reads synchronously (fire-and-forget refresh),
    // so the cache must be seeded before the first event is processed.
    await getCachedMode();

    stream.push(
      sseFrame(
        {
          id: "e1",
          type: "annotation:created",
          timestamp: 1,
          payload: { annotationId: "a1", fileName: "a.md" },
        },
        "e1",
      ),
    );
    stream.end();
    await promise.catch(() => {});

    expect(deliveredTypes()).toEqual([]);
    // Suppressed events still advance the event id, so a reconnect does not
    // re-deliver them.
    expect(onEventId).toHaveBeenCalledWith("e1");
  });

  // The Solo->Tandem release wake. The release route flips mode server-side and
  // fires this microseconds later in the SAME handler, but the consumer's gate
  // reads `cachedMode` (fire-and-forget refresh + a 2s TTL early-return), so the
  // cache still says "solo" and the wake — the one event WS-A2's release exists to
  // deliver — was suppressed AND checkpointed past, so never replayed.
  //
  // Any Solo session that saw ANY non-chat event has a warm "solo" cache, and
  // accept/dismiss and document:* still flow (the server hold is deliberately
  // narrow), so this was the common case, not an edge.
  it("delivers the Solo->Tandem release wake even with a stale solo cache", async () => {
    stub.on("/api/mode", () => new Response(JSON.stringify({ mode: "solo" }), { status: 200 }));
    const promise = connectAndStream(
      undefined,
      () => {},
      () => {},
    );

    // Warm the cache to "solo" — exactly the state the release lands in.
    await getCachedMode();

    stream.push(
      sseFrame(
        {
          id: "w1",
          type: "annotation:created",
          timestamp: 1,
          payload: {
            annotationId: "wake_abc123",
            annotationType: "comment",
            content: "Solo mode ended. Call tandem_checkInbox…",
            textSnippet: "",
          },
        },
        "w1",
      ),
    );
    stream.end();
    await promise.catch(() => {});

    expect(deliveredTypes()).toEqual(["annotation:created"]);
  });

  // The exemption must be exactly the disjoint `wake_` namespace and nothing
  // wider — a real user comment in Solo must still be suppressed.
  it("still suppresses a real annotation:created in solo", async () => {
    stub.on("/api/mode", () => new Response(JSON.stringify({ mode: "solo" }), { status: 200 }));
    const promise = connectAndStream(
      undefined,
      () => {},
      () => {},
    );
    await getCachedMode();

    stream.push(
      sseFrame(
        {
          id: "a1",
          type: "annotation:created",
          timestamp: 1,
          payload: {
            annotationId: "ann_real",
            annotationType: "comment",
            content: "private thought",
            textSnippet: "hello",
          },
        },
        "a1",
      ),
    );
    stream.end();
    await promise.catch(() => {});

    expect(deliveredTypes()).toEqual([]);
  });

  it("ALWAYS delivers chat:message events regardless of mode", async () => {
    stub.on("/api/mode", () => new Response(JSON.stringify({ mode: "solo" }), { status: 200 }));
    const promise = connectAndStream(
      undefined,
      () => {},
      () => {},
    );

    stream.push(
      sseFrame(
        {
          id: "c1",
          type: "chat:message",
          timestamp: 1,
          payload: { messageId: "m", text: "hi", replyTo: null, anchor: null },
        },
        "c1",
      ),
    );
    stream.end();
    await promise.catch(() => {});

    expect(deliveredTypes()).toEqual(["chat:message"]);
  });

  it("delivers non-chat wake-worthy events when mode is tandem", async () => {
    stub.on("/api/mode", () => new Response(JSON.stringify({ mode: "tandem" }), { status: 200 }));
    const promise = connectAndStream(
      undefined,
      () => {},
      () => {},
    );

    stream.push(
      sseFrame(
        {
          id: "e2",
          type: "annotation:created",
          timestamp: 1,
          payload: { annotationId: "a2", fileName: "a.md" },
        },
        "e2",
      ),
    );
    stream.end();
    await promise.catch(() => {});

    expect(deliveredTypes()).toEqual(["annotation:created"]);
  });

  // #2069: `document:*` now fires on every tab click, open and close. The shared
  // consumer's awareness side effect runs AFTER `onEvent`, so without its own
  // gate each tab click would post
  // "processing: document:switched" and show Claude busy on a document it was
  // never asked about.
  async function awarenessPostsFor(type: string, payload: Record<string, unknown>) {
    stub.on("/api/mode", () => new Response(JSON.stringify({ mode: "tandem" }), { status: 200 }));
    const promise = connectAndStream(
      undefined,
      () => {},
      () => {},
    );
    stream.push(sseFrame({ id: "e1", type, timestamp: 1, documentId: "doc-1", payload }, "e1"));
    // Past the 500 ms debounce, with the stream still open so the flush runs.
    await vi.advanceTimersByTimeAsync(1_000);
    stream.end();
    await promise.catch(() => {});
    // The harness's handlers are first-match, so read the recorded calls
    // rather than registering a second awareness handler.
    return stub.calls
      .filter((c) => c.url.includes("/api/channel-awareness"))
      .map((c) => JSON.parse(String(c.init?.body ?? "{}")) as { status: string; active: boolean })
      .filter((p) => p.active);
  }

  it("posts no 'processing' awareness for document:* (#2069)", async () => {
    expect(await awarenessPostsFor("document:switched", { fileName: "a.md" })).toEqual([]);
  });

  it("control: an annotation event does post 'processing' awareness", async () => {
    const posts = await awarenessPostsFor("annotation:created", {
      annotationId: "a1",
      fileName: "a.md",
    });
    expect(posts.map((p) => p.status)).toEqual(["processing: annotation:created"]);
  });
});
