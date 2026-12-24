import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openServerPath, replayTutorial } from "../../src/client/utils/server-paths.js";
import { API_REPLAY_TUTORIAL } from "../../src/shared/api-paths.js";

function makeResponse(opts: {
  ok: boolean;
  status?: number;
  body?: unknown;
  rejectJson?: boolean;
}): Response {
  return {
    ok: opts.ok,
    status: opts.status ?? (opts.ok ? 200 : 500),
    json: opts.rejectJson
      ? () => Promise.reject(new SyntaxError("invalid JSON"))
      : () => Promise.resolve(opts.body ?? {}),
  } as unknown as Response;
}

describe("openServerPath", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns { ok: true } on 2xx and posts filePath + readOnly", async () => {
    fetchMock.mockResolvedValue(makeResponse({ ok: true }));
    const result = await openServerPath("/path/to/file.md");
    expect(result).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledOnce();
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({
      filePath: "/path/to/file.md",
      readOnly: false,
      force: false,
    });
  });

  it("threads readOnly option through to the body", async () => {
    fetchMock.mockResolvedValue(makeResponse({ ok: true }));
    await openServerPath("/changelog.md", { readOnly: true });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string).readOnly).toBe(true);
  });

  it("threads force option through to the body", async () => {
    fetchMock.mockResolvedValue(makeResponse({ ok: true }));
    await openServerPath("/sample/welcome.md", { force: true });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string).force).toBe(true);
  });

  it("returns server-provided message on non-2xx with JSON body", async () => {
    fetchMock.mockResolvedValue(
      makeResponse({ ok: false, status: 400, body: { message: "Path outside allowlist" } }),
    );
    const result = await openServerPath("/bad/path");
    expect(result).toEqual({ ok: false, error: "Path outside allowlist" });
  });

  it("uses notFoundMessage on 404 regardless of server body", async () => {
    fetchMock.mockResolvedValue(
      makeResponse({ ok: false, status: 404, body: { message: "Not found on disk" } }),
    );
    const result = await openServerPath("/missing.md", {
      notFoundMessage: "Custom missing message.",
    });
    expect(result).toEqual({ ok: false, error: "Custom missing message." });
  });

  it("falls back to failureMessage when server response has no JSON body", async () => {
    fetchMock.mockResolvedValue(makeResponse({ ok: false, status: 500, rejectJson: true }));
    const result = await openServerPath("/path.md", { failureMessage: "Custom failure." });
    expect(result).toEqual({ ok: false, error: "Custom failure." });
  });

  it("returns 'Server unavailable.' when fetch rejects (network error)", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    const result = await openServerPath("/path.md");
    expect(result).toEqual({ ok: false, error: "Server unavailable." });
  });

  it("does not leak the filePath into the returned error", async () => {
    // Defensive — callers can log results without exposing filesystem layout
    // beyond what the server itself surfaces via `message`.
    fetchMock.mockResolvedValue(
      makeResponse({ ok: false, status: 400, body: { message: "rejected" } }),
    );
    const result = await openServerPath("/secret/path/with/api-key-in-name.md");
    expect(result).toEqual({ ok: false, error: "rejected" });
  });
});

describe("replayTutorial (#2605)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("posts nothing to the replay route and returns the reset seed ids", async () => {
    fetchMock.mockResolvedValue(
      makeResponse({ ok: true, body: { data: { resetSeedIds: ["tutorial-suggest-1", 4] } } }),
    );
    expect(await replayTutorial()).toEqual({ ok: true, resetSeedIds: ["tutorial-suggest-1"] });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url.endsWith(API_REPLAY_TUTORIAL)).toBe(true);
    expect(init.method).toBe("POST");
    expect(init.body).toBeUndefined();
  });

  it("returns the server's message on failure", async () => {
    fetchMock.mockResolvedValue(
      makeResponse({ ok: false, status: 409, body: { message: "Couldn't keep a copy" } }),
    );
    expect(await replayTutorial()).toEqual({ ok: false, error: "Couldn't keep a copy" });
  });
});

/**
 * The bug class (#2605): Replay reopening the user's edited welcome.md, which
 * is what a force-open of `welcomePath` does. Settings must go through the
 * route that restores the original text.
 */
describe("Settings > Replay tutorial uses the restoring route", () => {
  const src = readFileSync(
    join(import.meta.dirname, "..", "..", "src", "client", "settings", "help-actions.svelte.ts"),
    "utf8",
  );
  const handler = src.slice(
    src.indexOf("async function handleReplayTutorial"),
    src.indexOf("const replay = createAction", src.indexOf("async function handleReplayTutorial")),
  );

  it("calls replayTutorial()", () => {
    expect(handler).toMatch(/await replayTutorial\(\)/);
  });

  it("never opens welcomePath through openServerPath", () => {
    expect(handler).not.toMatch(/openServerPath\s*\(/);
    expect(src).not.toMatch(/openServerPath\([^)]*welcomePath/);
  });
});
