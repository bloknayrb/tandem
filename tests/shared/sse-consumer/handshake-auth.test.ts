import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ControllableStream,
  createFetchStub,
  installConsumerFakeTimers,
  sseResponse,
} from "../../helpers/fetch-harness.js";
import { connectAndStream, resetConsumerHost } from "../../helpers/sse-consumer-host.js";

describe("the SSE handshake's credentials", () => {
  let stub: ReturnType<typeof createFetchStub>;

  beforeEach(() => {
    vi.stubEnv("CLAUDE_PLUGIN_OPTION_AUTH_TOKEN", "M".repeat(32));
    vi.stubEnv("TANDEM_AUTH_TOKEN", undefined);
    installConsumerFakeTimers();
    stub = createFetchStub();
    stub.install();
    resetConsumerHost();
  });

  afterEach(() => {
    stub.restore();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it("carries the plugin's token, on a request that can be aborted", async () => {
    const stream = new ControllableStream();
    stub.on("/api/events", () => sseResponse(stream));

    const p = connectAndStream(undefined, () => {});

    await vi.waitFor(() => expect(stub.calls.length).toBe(1));
    const call = stub.calls[0]!;
    expect(call.url).toBe("http://127.0.0.1:3479/api/events");
    const headers = new Headers(call.init?.headers);
    expect(headers.get("Authorization")).toBe(`Bearer ${"M".repeat(32)}`);
    expect(headers.get("Accept")).toBe("text/event-stream");
    expect(call.init?.signal).toBeInstanceOf(AbortSignal);

    stream.end();
    await expect(p).rejects.toThrow("SSE stream ended");
  });
});
