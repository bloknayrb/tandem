// @vitest-environment happy-dom

/**
 * The desktop window opens before its server is up, so Settings can ask for
 * /api/info too early. It must ask again by itself: it used to say "couldn't
 * read this copy's details" until Settings was closed and reopened.
 */

import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _resetAppInfoCache } from "../../src/client/hooks/useAppInfo";
import { type AppInfoState, createAppInfo } from "../../src/client/hooks/useAppInfo.svelte";

const INFO = { version: "1.2.3", toolCount: 28, mcpSdkVersion: "1.0.0", transport: "http" };
const refused = () => Promise.reject(new TypeError("fetch failed"));
const answered = () => Promise.resolve({ ok: true, json: async () => INFO } as Response);

const fetchMock = vi.fn<() => Promise<Response>>();
let open = $state(false);
let appInfo: AppInfoState;
let destroy: () => void;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  fetchMock.mockReset();
  _resetAppInfoCache();
  open = true;
});

/** Run after the fetch answers are set: the first read starts at once. */
async function openSettings(): Promise<void> {
  destroy = $effect.root(() => {
    appInfo = createAppInfo(() => open);
  });
  flushSync();
  await vi.advanceTimersByTimeAsync(0);
}

afterEach(() => {
  destroy();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("createAppInfo before the server is up", () => {
  it("asks again until it is answered, then stops", async () => {
    fetchMock.mockImplementationOnce(refused).mockImplementationOnce(refused);
    fetchMock.mockImplementation(answered);
    await openSettings();
    expect(appInfo.info).toBeNull();
    expect(appInfo.loading).toBe(false);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(appInfo.info).toEqual(INFO);
    expect(console.warn).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does not ask again after an error answer", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 404, statusText: "Not Found" } as Response);
    await openSettings();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(appInfo.loading).toBe(false);
  });

  it("stops asking once Settings is closed", async () => {
    fetchMock.mockImplementation(refused);
    await openSettings();
    open = false;
    flushSync();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
