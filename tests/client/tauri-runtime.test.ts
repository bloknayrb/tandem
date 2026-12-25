import { afterEach, describe, expect, it, vi } from "vitest";
import { loadInvoke, TAURI_NOT_AVAILABLE } from "../../src/client/tauri/invoke";
import { isTauriRuntime } from "../../src/client/tauri/runtime";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.doUnmock("@tauri-apps/api/core");
  vi.restoreAllMocks();
});

describe("isTauriRuntime", () => {
  it("is false with no window", () => {
    vi.stubGlobal("window", undefined);
    expect(isTauriRuntime()).toBe(false);
  });

  it("is false when window has no __TAURI_INTERNALS__", () => {
    vi.stubGlobal("window", {});
    expect(isTauriRuntime()).toBe(false);
  });

  it("is true when __TAURI_INTERNALS__ is present (Tauri v2)", () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    expect(isTauriRuntime()).toBe(true);
  });
});

describe("loadInvoke when @tauri-apps/api/core cannot load", () => {
  const failImport = () =>
    vi.doMock("@tauri-apps/api/core", () => {
      throw new Error("chunk missing");
    });

  it("rejects quietly outside the desktop app", async () => {
    failImport();
    vi.stubGlobal("window", {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const invoke = await loadInvoke();
    await expect(invoke("anything")).rejects.toThrow(TAURI_NOT_AVAILABLE);
    expect(error).not.toHaveBeenCalled();
  });

  it("logs it inside the desktop app, where the chunk should exist", async () => {
    failImport();
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const invoke = await loadInvoke();
    await expect(invoke("anything")).rejects.toThrow(TAURI_NOT_AVAILABLE);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("[tauri]"), expect.anything());
  });
});
