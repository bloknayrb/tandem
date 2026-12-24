import { afterEach, describe, expect, it, vi } from "vitest";
import * as cowork from "../../src/client/cowork/cowork-invoke";
import * as keychain from "../../src/client/keychain/keychain-invoke";

/**
 * `loadInvoke`'s fallback (#2631): when `@tauri-apps/api/core` cannot be
 * loaded, callers get an invoke that rejects with a recognizable error rather
 * than a throw from the loader. In a browser that is routine and stays quiet;
 * inside the desktop app it means a broken bundle, so it is logged.
 */
vi.mock("@tauri-apps/api/core", () => {
  throw new Error("chunk failed to load");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each([
  ["cowork", cowork],
  ["keychain", keychain],
])("%s loadInvoke when the Tauri API cannot be loaded", (label, mod) => {
  it.each([
    ["in a browser: rejects, logs nothing", {}, 0],
    ["in the desktop app: rejects and logs", { __TAURI_INTERNALS__: {} }, 1],
  ])("%s", async (_name, win, logged) => {
    vi.stubGlobal("window", win);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const invoke = await mod.loadInvoke();

    await expect(invoke("any_command")).rejects.toThrow(mod.TAURI_NOT_AVAILABLE);
    expect(errSpy).toHaveBeenCalledTimes(logged);
    if (logged) expect(String(errSpy.mock.calls[0][0])).toContain(`[${label}]`);
  });
});
