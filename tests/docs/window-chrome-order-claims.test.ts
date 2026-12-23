import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT, rustSourceDefining } from "./rust-sources.js";

/**
 * `win_chrome.rs` removes the native title bar rows tao leaves above the
 * window. Two things it relies on are invisible to the compiler and to its own
 * unit tests, and both fail quietly.
 */
describe("the Windows frame fix's wiring", () => {
  it("is registered before the window-state plugin", () => {
    // Ready hooks run in registration order. Behind window-state, the restored
    // size is measured with tao's inset, and the window grows at every launch.
    const { code } = rustSourceDefining(/\.plugin\(win_chrome::plugin\(\)\)/, "the frame plugin");
    const frame = code.indexOf("win_chrome::plugin()");
    const state = code.indexOf("tauri_plugin_window_state::Builder::new()");
    expect(state).toBeGreaterThan(-1);
    expect(frame).toBeLessThan(state);
  });

  it("is matched to the tao version it was written against", () => {
    // `client_top` undoes exactly the inset tao computes. If a new tao changes
    // that number, the fix stops applying and the strip comes back. Before
    // updating this pin, compare `calculate_insets_for_dpi` and the
    // WM_NCCALCSIZE handler, then check the window's top row on Windows 11.
    const lock = readFileSync(join(REPO_ROOT, "src-tauri", "Cargo.lock"), "utf8");
    expect(lock.match(/name = "tao"\r?\nversion = "([^"]+)"/)?.[1]).toBe("0.37.1");
  });
});
