// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CONSOLE_UNLOCK_KEY,
  consoleAvailable,
  consoleUnlock,
  installConsoleUnlock,
  rememberConsoleUnlocked,
  UNLOCK_CLICKS,
  UNLOCK_WINDOW_MS,
} from "../../src/client/shell/console-unlock.svelte.js";
import {
  brandMenuThemeOptions,
  settingsThemeValues,
} from "../../src/client/shell/theme-options.js";

function mountBrand() {
  const btn = document.createElement("button");
  btn.dataset.testid = "titlebar-brand-menu";
  const img = document.createElement("img");
  btn.appendChild(img);
  document.body.appendChild(btn);
  return { btn, img };
}

describe("Console unlock", () => {
  let clock = 0;
  let uninstall: () => void = () => {};
  const push = vi.fn();

  beforeEach(() => {
    clock = 1_000;
    localStorage.clear();
    consoleUnlock.unlocked = false;
    push.mockClear();
    uninstall = installConsoleUnlock(push, () => clock);
  });
  afterEach(() => {
    uninstall();
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  const clickTimes = (el: Element, n: number, gap = 100) => {
    for (let i = 0; i < n; i++) {
      el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      clock += gap;
    }
  };

  it("stays hidden after one click short of the count", () => {
    const { img } = mountBrand();
    clickTimes(img, UNLOCK_CLICKS - 1);
    expect(consoleUnlock.unlocked).toBe(false);
    expect(push).not.toHaveBeenCalled();
    expect(brandMenuThemeOptions("dark").map((o) => o.value)).not.toContain("console");
  });

  it("unlocks on the seventh click inside the window, once, with one toast", () => {
    const { img } = mountBrand();
    clickTimes(img, UNLOCK_CLICKS);
    expect(consoleUnlock.unlocked).toBe(true);
    expect(localStorage.getItem(CONSOLE_UNLOCK_KEY)).toBe("1");
    expect(push).toHaveBeenCalledTimes(1);
    expect(push.mock.calls[0][0]).toMatchObject({ type: "theme-unlocked", severity: "info" });
    clickTimes(img, UNLOCK_CLICKS);
    expect(push).toHaveBeenCalledTimes(1);
    expect(brandMenuThemeOptions("dark").at(-1)).toEqual({ value: "console", label: "Console" });
    expect(settingsThemeValues("dark")).toEqual(["light", "warm", "dark", "system", "console"]);
  });

  it("forgets clicks older than the window", () => {
    const { btn } = mountBrand();
    clickTimes(btn, UNLOCK_CLICKS - 1);
    clock += UNLOCK_WINDOW_MS;
    clickTimes(btn, 1);
    expect(consoleUnlock.unlocked).toBe(false);
  });

  it("ignores clicks outside the brand button", () => {
    mountBrand();
    const other = document.createElement("div");
    other.dataset.testid = "titlebar-brand-menu-popover";
    document.body.appendChild(other);
    clickTimes(other, UNLOCK_CLICKS);
    expect(consoleUnlock.unlocked).toBe(false);
  });

  it("stops counting once uninstalled", () => {
    const { img } = mountBrand();
    uninstall();
    clickTimes(img, UNLOCK_CLICKS);
    expect(consoleUnlock.unlocked).toBe(false);
  });

  it("still unlocks for the page when storage throws", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    rememberConsoleUnlocked();
    expect(consoleUnlock.unlocked).toBe(true);
  });

  it("keeps Console listed for a user whose saved theme is Console", () => {
    expect(consoleAvailable("console")).toBe(true);
    expect(consoleAvailable("dark")).toBe(false);
  });
});
