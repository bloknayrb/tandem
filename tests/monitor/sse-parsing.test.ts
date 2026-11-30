import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectAndStream } from "../../src/monitor/index.js";
import { OWNERSHIP_CHANGED_SSE_FRAME } from "../../src/shared/events/wake-scope.js";
import {
  ControllableStream,
  createFetchStub,
  installMonitorFakeTimers,
  sseFrame,
  sseResponse,
} from "./fetch-harness.js";

describe("SSE parsing error isolation", () => {
  let stub: ReturnType<typeof createFetchStub>;
  let stream: ControllableStream;
  let stdoutSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    installMonitorFakeTimers();
    stub = createFetchStub();
    stub.install();
    stream = new ControllableStream();
    stub.on("/api/events", () => sseResponse(stream));
    stub.on("/api/mode", () => new Response(JSON.stringify({ mode: "tandem" }), { status: 200 }));
    stub.on("/api/channel-awareness", () => new Response("", { status: 200 }));
    stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const mod = await import("../../src/monitor/index.js");
    mod._resetMonitorStateForTests();
  });
  afterEach(() => {
    stub.restore();
    vi.useRealTimers();
    stdoutSpy.mockRestore();
  });

  it("advances past a malformed-JSON frame (drops the event; reconnect must not re-deliver)", async () => {
    // Behavior unified with the channel shim in #282: a permanently
    // unparseable frame advances lastEventId past it, otherwise a
    // reconnect would re-deliver the same garbage forever. Without the
    // advance, the server replays from the bad event on every retry and
    // the monitor wedges in an infinite parse-fail loop.
    const onEventId = vi.fn();
    const promise = connectAndStream(undefined, onEventId);

    // Frame 1: malformed JSON, but has an id
    stream.push(`id: evt_bad\ndata: {not json\n\n`);
    // Frame 2: valid frame, should get through
    stream.push(
      sseFrame(
        {
          id: "evt_ok",
          type: "chat:message",
          timestamp: 1,
          payload: { messageId: "m", text: "hi", replyTo: null, anchor: null },
        },
        "evt_ok",
      ),
    );
    stream.end();

    await promise.catch(() => {}); // "SSE stream ended" is expected
    expect(onEventId).toHaveBeenCalledWith("evt_bad");
    expect(onEventId).toHaveBeenCalledWith("evt_ok");
  });

  it("logs the specific parse error message (not just 'malformed')", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const onEventId = vi.fn();
    const promise = connectAndStream(undefined, onEventId);

    stream.push(`id: evt_bad\ndata: {not json\n\n`);
    stream.end();
    await promise.catch(() => {});

    // The real SyntaxError text for this payload, not a word the fixed prefix
    // ("SSE JSON parse failed") already carries.
    let syntaxMessage = "";
    try {
      JSON.parse("{not json");
    } catch (err) {
      syntaxMessage = (err as Error).message;
    }
    expect(syntaxMessage).not.toBe("");
    const msgs = errSpy.mock.calls.map((c) => c.join(" "));
    expect(msgs.some((m) => m.includes(syntaxMessage))).toBe(true);
    errSpy.mockRestore();
  });

  it("handles a frame split across multiple chunks (decoder.decode stream: true)", async () => {
    const onEventId = vi.fn();
    const promise = connectAndStream(undefined, onEventId);

    const payload = JSON.stringify({
      id: "split",
      type: "chat:message",
      timestamp: 1,
      payload: { messageId: "m", text: "hi", replyTo: null, anchor: null },
    });
    const frame = `id: split\ndata: ${payload}\n\n`;
    stream.push(frame.slice(0, 15));
    stream.push(frame.slice(15, 40));
    stream.push(frame.slice(40));
    stream.end();

    await promise.catch(() => {});
    expect(onEventId).toHaveBeenCalledWith("split");
  });
});

describe("SSE buffer overflow", () => {
  let stub: ReturnType<typeof createFetchStub>;
  let stream: ControllableStream;
  let stdoutSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    installMonitorFakeTimers();
    stub = createFetchStub();
    stub.install();
    stream = new ControllableStream();
    stub.on("/api/events", () => sseResponse(stream));
    stub.on("/api/mode", () => new Response(JSON.stringify({ mode: "tandem" }), { status: 200 }));
    stub.on("/api/channel-awareness", () => new Response("", { status: 200 }));
    stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const mod = await import("../../src/monitor/index.js");
    mod._resetMonitorStateForTests();
  });
  afterEach(() => {
    stub.restore();
    vi.useRealTimers();
    stdoutSpy.mockRestore();
  });

  it("throws when the buffer grows past 1MB without a frame boundary, advancing past the frame's id", async () => {
    const onEventId = vi.fn();
    const promise = connectAndStream(undefined, onEventId, () => {});
    stream.push("id: oversize-1\ndata: " + "x".repeat(1_100_000));
    await expect(promise).rejects.toThrow(/SSE buffer exceeded/);
    // The retry loop reconnects with `Last-Event-ID` and never gives up
    // (#1804). Without the advance the server replays the same frame, which
    // throws here again before it can be parsed — every 30s for the session.
    expect(onEventId).toHaveBeenCalledWith("oversize-1");
  });

  it("cannot advance past an oversize frame that carries no id, and still throws", async () => {
    const onEventId = vi.fn();
    const promise = connectAndStream(undefined, onEventId, () => {});
    stream.push("data: " + "x".repeat(1_100_000));
    await expect(promise).rejects.toThrow(/SSE buffer exceeded/);
    expect(onEventId).not.toHaveBeenCalled();
  });

  it("delivers the complete frames ahead of an oversize partial before throwing on it", async () => {
    const onEventId = vi.fn();
    const promise = connectAndStream(undefined, onEventId, () => {});
    const small = sseFrame(
      {
        id: "small",
        type: "chat:message",
        timestamp: 1,
        payload: { messageId: "m", text: "hi", replyTo: null, anchor: null },
      },
      "small",
    );
    // One chunk: a whole small frame, then the head of a frame that never ends.
    stream.push(`${small}id: oversize-2\ndata: ${"x".repeat(1_100_000)}`);
    await expect(promise).rejects.toThrow(/SSE buffer exceeded/);
    // The check runs after the boundary loop, so the small frame was
    // delivered and the id read off the buffer is the oversize frame's own —
    // not the small frame's, which would skip nothing.
    expect(onEventId.mock.calls.map((c) => c[0])).toEqual(["small", "oversize-2"]);
  });

  it("allows a single 900KB event that ends with a proper boundary", async () => {
    const onEventId = vi.fn();
    const promise = connectAndStream(undefined, onEventId, () => {});

    const payload = JSON.stringify({
      id: "big",
      type: "chat:message",
      timestamp: 1,
      payload: { messageId: "m", text: "x".repeat(900_000), replyTo: null, anchor: null },
    });
    stream.push(`id: big\ndata: ${payload}\n\n`);
    stream.end();
    await promise.catch(() => {});

    expect(onEventId).toHaveBeenCalledWith("big");
  });
});

describe("EPIPE on stdout.write", () => {
  let stub: ReturnType<typeof createFetchStub>;
  let stream: ControllableStream;
  let stdoutSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    installMonitorFakeTimers();
    stub = createFetchStub();
    stub.install();
    stream = new ControllableStream();
    stub.on("/api/events", () => sseResponse(stream));
    stub.on("/api/mode", () => new Response(JSON.stringify({ mode: "tandem" }), { status: 200 }));
    stub.on("/api/channel-awareness", () => new Response("", { status: 200 }));
    stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const mod = await import("../../src/monitor/index.js");
    mod._resetMonitorStateForTests();
  });
  afterEach(() => {
    stub.restore();
    vi.useRealTimers();
    stdoutSpy.mockRestore();
  });

  it("does NOT call onEventId when stdout.write throws (regression fence for #288)", async () => {
    // Regression fence: if a future refactor moves `onEventId(eventId)` above
    // the write or drops the order guarantee, lastEventId would advance past
    // an event that never reached the plugin host — the server would have no
    // way to replay it on reconnect.
    stdoutSpy.mockImplementationOnce(() => {
      throw new Error("EPIPE");
    });
    const onEventId = vi.fn();
    const promise = connectAndStream(undefined, onEventId);

    stream.push(
      sseFrame(
        {
          id: "e1",
          type: "chat:message",
          timestamp: 1,
          payload: { messageId: "m", text: "hi", replyTo: null, anchor: null },
        },
        "e1",
      ),
    );

    await expect(promise).rejects.toThrow("EPIPE");
    expect(onEventId).not.toHaveBeenCalledWith("e1");
  });
});

describe("installStdoutErrorHandler (async EPIPE)", () => {
  it("logs stderr and exits 1 when stdout emits 'error' (async EPIPE)", async () => {
    // The PR's headline fix: process.stdout.write does NOT synchronously throw
    // on EPIPE. Node emits an 'error' event asynchronously when the plugin-host
    // read end closes mid-stream. Without a listener, writes keep advancing
    // lastEventId past events that never arrived. This test fences that the
    // handler (a) logs to stderr so support has a trail, and (b) exits 1.
    //
    // Not "so the host respawns us" — it does not. `probe-monitor-respawn.py`
    // measured one start and no retry at either exit code (spike F9). Exiting
    // is a clean shutdown: a monitor that cannot write cannot deliver, and
    // carrying on would advance lastEventId past events nobody received.
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const mod = await import("../../src/monitor/index.js");
    const err = new Error("EPIPE");

    mod._monitorTestExports.onStdoutError(err);

    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("stdout error"), err);
    expect(exitSpy).toHaveBeenCalledWith(1);

    errSpy.mockRestore();
    exitSpy.mockRestore();
  });
});

describe("SSE resume behavior", () => {
  let stub: ReturnType<typeof createFetchStub>;
  let stdoutSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    installMonitorFakeTimers();
    stub = createFetchStub();
    stub.install();
    stub.on("/api/mode", () => new Response(JSON.stringify({ mode: "tandem" }), { status: 200 }));
    stub.on("/api/channel-awareness", () => new Response("", { status: 200 }));
    stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const mod = await import("../../src/monitor/index.js");
    mod._resetMonitorStateForTests();
  });
  afterEach(() => {
    stub.restore();
    vi.useRealTimers();
    stdoutSpy.mockRestore();
  });

  it("resume: Last-Event-ID header on reconnect matches the last delivered id", async () => {
    const stream1 = new ControllableStream();
    const stream2 = new ControllableStream();
    let attempts = 0;
    const headersSeen: Array<Record<string, string>> = [];

    stub.on("/api/events", (_url, init) => {
      attempts++;
      const hdrs: Record<string, string> = {};
      const raw = init?.headers;
      if (raw && typeof raw === "object") {
        if (raw instanceof Headers) {
          raw.forEach((v, k) => {
            hdrs[k.toLowerCase()] = v;
          });
        } else {
          for (const [k, v] of Object.entries(raw as Record<string, string>)) {
            hdrs[k.toLowerCase()] = String(v);
          }
        }
      }
      headersSeen.push(hdrs);
      if (attempts === 1) return sseResponse(stream1);
      return sseResponse(stream2);
    });

    let lastId: string | undefined;
    const p1 = connectAndStream(undefined, (id) => {
      lastId = id;
    });
    stream1.push(
      sseFrame(
        {
          id: "e7",
          type: "document:opened",
          timestamp: 1,
          payload: { fileName: "a.md", format: "md" },
        },
        "e7",
      ),
    );
    await vi.advanceTimersByTimeAsync(10);
    stream1.end();
    await p1.catch(() => {});

    expect(lastId).toBe("e7");

    const p2 = connectAndStream(lastId, () => {});
    stream2.end();
    await p2.catch(() => {});

    expect(headersSeen).toHaveLength(2);
    expect(headersSeen[0]["last-event-id"]).toBeUndefined();
    expect(headersSeen[1]["last-event-id"]).toBe("e7");
  });
});

describe("the ownership-changed nudge (#2358 PR 4a)", () => {
  let stub: ReturnType<typeof createFetchStub>;
  let stream: ControllableStream;
  let stdoutSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    installMonitorFakeTimers();
    stub = createFetchStub();
    stub.install();
    stream = new ControllableStream();
    stub.on("/api/events", () => sseResponse(stream));
    stub.on("/api/mode", () => new Response(JSON.stringify({ mode: "tandem" }), { status: 200 }));
    stub.on("/api/channel-awareness", () => new Response("", { status: 200 }));
    stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const mod = await import("../../src/monitor/index.js");
    mod._resetMonitorStateForTests();
  });
  afterEach(() => {
    stub.restore();
    vi.useRealTimers();
    stdoutSpy.mockRestore();
  });

  it("prints one payload-free wake line, advances no event id and logs no validation failure", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const onEventId = vi.fn();
    const promise = connectAndStream(undefined, onEventId);
    stream.push(OWNERSHIP_CHANGED_SSE_FRAME);
    stream.end();
    await promise.catch(() => {});

    const lines = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(lines).toEqual(["Tandem: ownership-changed — call tandem_checkInbox for details\n"]);
    expect(onEventId).not.toHaveBeenCalled();
    const logged = errSpy.mock.calls.map((c) => c.join(" "));
    expect(logged.some((m) => m.includes("failed validation"))).toBe(false);
    errSpy.mockRestore();
  });

  it("an older consumer, blind to the event line, logs one validation failure and advances nothing", async () => {
    // What a monitor or shim older than PR 4a sees: it reads only `id:` and
    // `data:`, so the frame is `data: {}` with no id (ownership design §9.1).
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const onEventId = vi.fn();
    const promise = connectAndStream(undefined, onEventId);
    stream.push(OWNERSHIP_CHANGED_SSE_FRAME.replace(/^event: .*\n/, ""));
    stream.end();
    await promise.catch(() => {});

    expect(stdoutSpy).not.toHaveBeenCalled();
    expect(onEventId).not.toHaveBeenCalled();
    const logged = errSpy.mock.calls.map((c) => c.join(" "));
    expect(logged.filter((m) => m.includes("failed validation"))).toHaveLength(1);
    errSpy.mockRestore();
  });
});
