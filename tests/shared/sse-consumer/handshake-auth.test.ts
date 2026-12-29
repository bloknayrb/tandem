import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveTandemUrl } from "../../../src/shared/cli-runtime.js";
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
    vi.stubEnv("CLAUDE_PLUGIN_OPTION_SERVER_URL", "http://plugin-host:4567");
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

  it("goes to the plugin's URL with the plugin's token, on a request that can be aborted", async () => {
    const stream = new ControllableStream();
    stub.on("/api/events", () => sseResponse(stream));

    const p = connectAndStream(
      undefined,
      () => {},
      () => {},
      resolveTandemUrl(),
    );

    await vi.waitFor(() => expect(stub.calls.length).toBe(1));
    const call = stub.calls[0]!;
    expect(call.url).toBe("http://plugin-host:4567/api/events");
    const headers = new Headers(call.init?.headers);
    expect(headers.get("Authorization")).toBe(`Bearer ${"M".repeat(32)}`);
    expect(headers.get("Accept")).toBe("text/event-stream");
    expect(call.init?.signal).toBeInstanceOf(AbortSignal);

    stream.end();
    await expect(p).rejects.toThrow("SSE stream ended");
  });

  it("is the consumer's one request without a timeout, and only to the event stream", () => {
    // Everything else the consumer sends goes through `fetchWithTimeout`. A
    // second `authFetch` would be a request that can hang for good.
    const src = readFileSync(
      new URL("../../../src/shared/sse-consumer.ts", import.meta.url),
      "utf8",
    );
    expect(src.match(/\bauthFetch\s*\(/g)).toHaveLength(1);
    expect(src).toContain("authFetch(`${opts.tandemUrl}${API_EVENTS}`");
  });
});
