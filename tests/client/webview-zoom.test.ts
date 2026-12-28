// @vitest-environment happy-dom

import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => ({ desktop: true, setZoom: vi.fn(async (_level: number) => {}) }));
vi.mock(import("../../src/client/tauri/runtime"), async (importOriginal) => ({
  ...(await importOriginal()),
  isTauriRuntime: () => env.desktop,
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ setZoom: env.setZoom }),
}));

import { isCustomShortcut } from "../../src/client/actions/keybindings.js";
import { getActionsMap } from "../../src/client/actions/registry.svelte.js";
import { buildOverrides } from "../../src/client/actions/shortcut-conflicts.js";
import DisplayMenu from "../../src/client/shell/DisplayMenu.svelte";
import { startWebViewZoom, webViewZoom } from "../../src/client/zoom/webview-zoom.svelte.js";
import ZoomStatus from "../../src/client/zoom/ZoomStatus.svelte";
import { ZOOM_STORAGE_KEY } from "../../src/shared/constants.js";
import { installLocalStorageStub } from "../helpers/local-storage-stub.js";

const saved = () => localStorage.getItem(ZOOM_STORAGE_KEY);
const press = (key: string, init: KeyboardEventInit = {}) => {
  const e = new KeyboardEvent("keydown", {
    key,
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  document.body.dispatchEvent(e);
  return e;
};

let stop = () => {};
const start = (isShortcut: (e: KeyboardEvent) => boolean = () => false) => {
  stop = startWebViewZoom(isShortcut);
};

beforeEach(() => {
  installLocalStorageStub();
  env.desktop = true;
  env.setZoom.mockReset().mockResolvedValue(undefined);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  stop();
  vi.restoreAllMocks();
});

describe("the desktop window's zoom (#2862)", () => {
  it("restores the saved zoom, and saves what is on screen after a key", async () => {
    localStorage.setItem(ZOOM_STORAGE_KEY, "1.3"); // saved by 1.4 while the window was at 1.25
    start();
    await waitFor(() => expect(saved()).toBe("1.25"));
    expect(env.setZoom.mock.calls).toEqual([[1.25]]);
    expect(press("=", { code: "Equal" }).defaultPrevented).toBe(true);
    await waitFor(() => expect(saved()).toBe("1.5"));
    expect(env.setZoom).toHaveBeenLastCalledWith(1.5);
  });

  it("zooms and saves with Ctrl+scroll, and leaves a plain scroll alone", async () => {
    start();
    const scroll = (ctrlKey: boolean) => {
      const e = new WheelEvent("wheel", { deltaY: -100, cancelable: true });
      Object.defineProperty(e, "ctrlKey", { value: ctrlKey });
      window.dispatchEvent(e);
      return e.defaultPrevented;
    };
    expect(scroll(false)).toBe(false);
    expect(webViewZoom()).toBe(1);
    expect(scroll(true)).toBe(true);
    await waitFor(() => expect(saved()).toBe("1.1"));
  });

  it("counts every one of several fast presses", async () => {
    start();
    for (let i = 0; i < 3; i++) press("=");
    expect(webViewZoom()).toBe(1.5);
    await waitFor(() => expect(saved()).toBe("1.5"));
  });

  it("goes back to the zoom on screen when the window refuses one", async () => {
    start();
    await waitFor(() => expect(saved()).toBe("1"));
    env.setZoom.mockRejectedValue(new Error("no"));
    press("=");
    await waitFor(() => expect(webViewZoom()).toBe(1));
    expect(saved()).toBe("1");
  });

  it("sends one level at a time, and ends on the last one asked for", async () => {
    start();
    await waitFor(() => expect(saved()).toBe("1"));
    const done: Array<() => void> = [];
    env.setZoom.mockReset().mockImplementation(() => new Promise<void>((r) => done.push(r)));
    press("=");
    press("=");
    press("=");
    await waitFor(() => expect(done).toHaveLength(1));
    done[0]();
    await waitFor(() => expect(done).toHaveLength(2));
    done[1]();
    await waitFor(() => expect(saved()).toBe("1.5"));
    expect(env.setZoom.mock.calls).toEqual([[1.1], [1.5]]);
  });

  it("Reset reaches the window even when the zoom reads 100%", async () => {
    start();
    await waitFor(() => expect(env.setZoom).toHaveBeenCalledTimes(1));
    press("0", { code: "Digit0" });
    await waitFor(() => expect(env.setZoom).toHaveBeenCalledTimes(2));
  });

  it("lets a shortcut being recorded have the key", () => {
    start();
    const record = (e: KeyboardEvent) => e.stopPropagation();
    window.addEventListener("keydown", record, { capture: true });
    press("=");
    window.removeEventListener("keydown", record, { capture: true });
    expect(webViewZoom()).toBe(1);
  });

  it("lets a shortcut the user chose have the key, whatever it types", () => {
    const chosen = buildOverrides({
      "comment-on-selection": { ctrlOrMeta: true, alt: false, shift: true, code: "Digit0" },
    });
    expect(chosen.size).toBe(1);
    start((e) => isCustomShortcut(e, chosen));
    // On a German keyboard.
    expect(press("=", { code: "Digit0", shiftKey: true }).defaultPrevented).toBe(false);
    expect(webViewZoom()).toBe(1);
    press("+", { code: "BracketRight" });
    expect(webViewZoom()).toBe(1.1);
  });

  it("starts at 100% from a saved zoom that is blank", async () => {
    localStorage.setItem(ZOOM_STORAGE_KEY, "");
    start();
    await waitFor(() => expect(saved()).toBe("1"));
  });

  it("leaves zoom to the browser outside the desktop app", async () => {
    env.desktop = false;
    start();
    expect(webViewZoom()).toBeNull();
    expect(press("=").defaultPrevented).toBe(false);
    expect(getActionsMap().has("reset-zoom")).toBe(false);
    const { queryByTestId } = render(DisplayMenu, {
      props: { textSize: "m", editorMeasure: "comfortable", onUpdate: () => {} },
    });
    await fireEvent.click(queryByTestId("display-menu-trigger")!);
    expect(queryByTestId("display-menu-zoom-reset")).toBeNull();
    expect(env.setZoom).not.toHaveBeenCalled();
  });

  it("is a command in the palette while the window is open", () => {
    start();
    press("=");
    getActionsMap().get("reset-zoom")?.run();
    expect(webViewZoom()).toBe(1);
    stop();
    expect(getActionsMap().has("reset-zoom")).toBe(false);
  });
});

describe("where the zoom shows", () => {
  it("the status bar shows any zoom but 100%, and a click resets it", async () => {
    start();
    const { queryByTestId } = render(ZoomStatus);
    expect(queryByTestId("status-zoom-reset")).toBeNull();
    expect(queryByTestId("status-zoom-live")?.textContent).toBe("");
    press("=");
    await tick();
    expect(queryByTestId("status-zoom-reset")?.textContent?.trim()).toBe("Zoom 110%");
    expect(queryByTestId("status-zoom-live")?.textContent).toBe("Zoom 110%");
    await fireEvent.click(queryByTestId("status-zoom-reset")!);
    expect(queryByTestId("status-zoom-reset")).toBeNull();
    expect(webViewZoom()).toBe(1);
  });

  it("says nothing when the saved zoom could not be restored", async () => {
    localStorage.setItem(ZOOM_STORAGE_KEY, "1.25");
    env.setZoom.mockRejectedValue(new Error("no"));
    start();
    const { getByTestId } = render(ZoomStatus);
    await waitFor(() => expect(webViewZoom()).toBe(1));
    await tick();
    expect(getByTestId("status-zoom-live").textContent).toBe("");
  });

  it.each([true, false])(
    "a reset from the keyboard keeps the focus (editor shown: %s)",
    async (shown) => {
      const bar = document.createElement("div");
      bar.dataset.statusFocusRoot = "";
      const editor = document.createElement("div");
      editor.className = "tandem-editor";
      for (const el of [bar, editor]) el.tabIndex = -1;
      document.body.append(bar);
      if (shown) document.body.append(editor);
      start();
      press("=");
      const { getByTestId } = render(ZoomStatus, { target: bar });
      getByTestId("status-zoom-reset").focus();
      await fireEvent.click(getByTestId("status-zoom-reset"));
      expect(document.activeElement).toBe(shown ? editor : bar);
      bar.remove();
      editor.remove();
    },
  );

  it("the Display menu stays open while its zoom items are used", async () => {
    start();
    const { getByTestId } = render(DisplayMenu, {
      props: { textSize: "m", editorMeasure: "comfortable", onUpdate: () => {} },
    });
    await fireEvent.click(getByTestId("display-menu-trigger"));
    await fireEvent.click(getByTestId("display-menu-zoom-in"));
    await fireEvent.click(getByTestId("display-menu-zoom-in"));
    expect(getByTestId("display-menu-zoom-level").textContent).toBe("125%");
    await fireEvent.click(getByTestId("display-menu-zoom-reset"));
    expect(getByTestId("display-menu-zoom-level").textContent).toBe("100%");
  });
});
