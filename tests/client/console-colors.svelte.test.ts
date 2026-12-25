// @vitest-environment happy-dom

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ConsoleColorSettings from "../../src/client/components/ConsoleColorSettings.svelte";
import { createTheme } from "../../src/client/hooks/useTheme.svelte";
import { consoleColors } from "../../src/client/shell/console-colors.svelte";
import { installLocalStorageStub } from "../helpers/local-storage-stub.js";

const KEY = "tandem:console-colors";
const root = document.documentElement;

/** A fresh copy of the store, as a newly opened window would read it. */
async function open() {
  vi.resetModules();
  return (await import("../../src/client/shell/console-colors.svelte")).consoleColors;
}

beforeEach(() => {
  installLocalStorageStub();
  delete root.dataset.consoleColors;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("the Console color set", () => {
  it("is classic until changed, and for a value it doesn't know", async () => {
    expect((await open()).current).toBe("classic");
    localStorage.setItem(KEY, "beige");
    expect((await open()).current).toBe("classic");
  });

  it("remembers the choice for the next window", async () => {
    const colors = await open();
    colors.set("slate");
    expect(colors.remembered).toBe(true);
    expect((await open()).current).toBe("slate");
  });

  it("still changes, and says so, when storage refuses the write", async () => {
    const colors = await open();
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: () => {
        throw new Error("denied");
      },
    });
    colors.set("slate");
    expect(colors.current).toBe("slate");
    expect(colors.remembered).toBe(false);
  });

  it("tells a screen reader so in a status that was already there", async () => {
    consoleColors.set("classic");
    const { getByRole } = render(ConsoleColorSettings);
    const status = getByRole("status");
    expect(status.textContent?.trim()).toBe("");
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: () => {
        throw new Error("denied");
      },
    });
    await fireEvent.click(getByRole("radio", { name: "Slate" }));
    expect(getByRole("status")).toBe(status);
    expect(status.textContent).toContain("can't save that choice");
  });

  it("reaches the page in any theme, so a later switch to Console has it", () => {
    consoleColors.set("slate");
    const stop = $effect.root(() =>
      createTheme(
        () => "dark",
        () => "light",
        () => {},
      ),
    );
    flushSync();
    expect(root.dataset.theme).toBe("dark");
    expect(root.dataset.consoleColors).toBe("slate");
    consoleColors.set("classic");
    flushSync();
    expect(root.dataset.consoleColors).toBe("classic");
    stop();
  });

  it("is a radio group the arrow keys move", async () => {
    consoleColors.set("classic");
    const { getByRole } = render(ConsoleColorSettings);
    const classic = getByRole("radio", { name: "Classic" });
    expect(classic.getAttribute("aria-checked")).toBe("true");
    await fireEvent.keyDown(classic, { key: "ArrowRight" });
    expect(consoleColors.current).toBe("slate");
    expect(getByRole("radio", { name: "Slate" }).getAttribute("aria-checked")).toBe("true");
  });
});

describe("before the app starts", () => {
  const html = readFileSync(join(import.meta.dirname, "..", "..", "index.html"), "utf-8");
  const script = [
    ...new DOMParser().parseFromString(html, "text/html").querySelectorAll("script:not([src])"),
  ]
    .map((el) => el.textContent ?? "")
    .find((code) => code.includes(KEY));

  it("applies a saved Slate, even with damaged settings", () => {
    localStorage.setItem("tandem:settings", "{");
    localStorage.setItem(KEY, "slate");
    new Function(script ?? "throw new Error('no pre-paint script')")();
    expect(root.dataset.consoleColors).toBe("slate");
  });
});
