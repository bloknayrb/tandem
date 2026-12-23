import { describe, expect, it } from "vitest";
import { rustSourceDefining } from "./rust-sources.js";

/**
 * `win_chrome.rs` removes the native title bar rows tao leaves above the
 * window. Behind window-state, the restored size would be measured with those
 * rows still there, and the window would grow at every launch.
 */
describe("the Windows frame fix's wiring", () => {
  it("is registered before the window-state plugin", () => {
    const { code } = rustSourceDefining(/\.plugin\(win_chrome::plugin\(\)\)/, "the frame plugin");
    const frame = code.indexOf("win_chrome::plugin()");
    const state = code.indexOf("tauri_plugin_window_state::Builder::new()");
    expect(state).toBeGreaterThan(-1);
    expect(frame).toBeLessThan(state);
  });
});
