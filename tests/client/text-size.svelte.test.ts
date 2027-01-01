// @vitest-environment happy-dom

import { readFileSync } from "node:fs";
import { render } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getActionsMap } from "../../src/client/actions/registry.svelte.js";
import {
  EDITOR_MEASURE_CH,
  loadSettings,
  mergeAndClampSettings,
} from "../../src/client/hooks/useTandemSettings.js";
import {
  _resetTandemSettingsSingletonForTests,
  createTandemSettings,
} from "../../src/client/hooks/useTandemSettings.svelte.js";
import { FULL_BESIDE_CARDS } from "../../src/client/layout/editor-stage.svelte.js";
import {
  namedTextSize,
  TEXT_SIZE_PX,
  TEXT_SIZE_STEPS,
  textPx,
  textSizeLabel,
  textSizeStep,
} from "../../src/client/settings/text-size.js";
import { createTextSizeControl } from "../../src/client/settings/text-size-control.svelte.js";
import ViewStatus from "../../src/client/status/ViewStatus.svelte";
import { TANDEM_SETTINGS_KEY } from "../../src/shared/constants.js";
import { installLocalStorageStub } from "../helpers/local-storage-stub.js";

const store = (blob: object) => localStorage.setItem(TANDEM_SETTINGS_KEY, JSON.stringify(blob));

beforeEach(() => {
  installLocalStorageStub();
  _resetTandemSettingsSingletonForTests();
});

describe("text size steps", () => {
  it("walk every step up and down, naming the three that have a name", () => {
    for (const px of Object.values(TEXT_SIZE_PX)) expect(TEXT_SIZE_STEPS).toContain(px);
    const walk = (change: "larger" | "smaller") => {
      let s = { textSize: "m" as const, textSizePx: change === "larger" ? 12 : 28 } as Parameters<
        typeof textPx
      >[0];
      const seen = [textPx(s)];
      for (
        let next = textSizeStep(textPx(s), change);
        next;
        next = textSizeStep(textPx(s), change)
      ) {
        s = { ...s, ...next };
        seen.push(textPx(s));
        expect(s.textSizePx === null).toBe(namedTextSize(textPx(s)) !== null);
      }
      return seen;
    };
    expect(walk("larger")).toEqual(TEXT_SIZE_STEPS);
    expect(walk("smaller")).toEqual([...TEXT_SIZE_STEPS].reverse());
    expect([16, 20].map(textSizeLabel)).toEqual(["Medium", "20 px"]);
  });

  it("load from the saved settings, and anything else falls back to the named size", () => {
    store({ textSize: "l", textSizePx: 22 });
    expect(textPx(loadSettings())).toBe(22);
    for (const bad of [17, 16, "22", null, 1e9, {}]) {
      store({ textSize: "l", textSizePx: bad });
      expect(textPx(loadSettings()), String(bad)).toBe(18);
    }
  });

  it("give way when a named size is picked, and only then", () => {
    const at22 = mergeAndClampSettings(loadSettings(), { textSizePx: 22 });
    expect(textPx(mergeAndClampSettings(at22, { spellcheck: false }))).toBe(22);
    expect(textPx(mergeAndClampSettings(at22, { textSize: "m" }))).toBe(16);
    expect(textPx(mergeAndClampSettings(at22, { textSizePx: 17 }))).toBe(16);
  });
});

describe("the text size on the page", () => {
  let stop = () => {};
  const press = (
    code: string,
    key = "",
    init: KeyboardEventInit = {},
    on: Element = document.body,
  ) => {
    const e = new KeyboardEvent("keydown", {
      key,
      code,
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
      ...init,
    });
    on.dispatchEvent(e);
    flushSync();
    return e.defaultPrevented;
  };
  const css = (name: string) => document.documentElement.style.getPropertyValue(name);
  const start = (overrides = new Map()) => {
    stop = $effect.root(() => createTextSizeControl(() => overrides));
    flushSync();
  };
  afterEach(() => stop());

  it("follows the shortcuts and the commands, and is saved", () => {
    start();
    expect(css("--tandem-editor-font-size")).toBe("16px");
    expect(press("Period", ">")).toBe(true);
    expect(press("Period", ">")).toBe(true);
    expect(css("--tandem-editor-font-size")).toBe("20px");
    expect(textPx(loadSettings())).toBe(20);
    expect(press("Comma", "<")).toBe(true);
    getActionsMap().get("text-smaller")?.run();
    getActionsMap().get("text-smaller")?.run();
    getActionsMap().get("text-larger")?.run();
    expect(textPx(loadSettings())).toBe(16);
    expect(press("Comma", "<", { shiftKey: false })).toBe(false);
  });

  it("widens the line with text above Medium, and never narrows it", () => {
    start();
    expect(css("--tandem-text-scale")).toBe("1");
    createTandemSettings().updateSettings({ textSizePx: 28 });
    flushSync();
    expect(css("--tandem-text-scale")).toBe("1.75");
    createTandemSettings().updateSettings({ textSize: "s" });
    flushSync();
    expect(css("--tandem-text-scale")).toBe("1");
    expect(FULL_BESIDE_CARDS).toContain("var(--tandem-text-scale, 1)");
    // Beside cards, Full is at least as wide as Wide.
    expect(FULL_BESIDE_CARDS).toContain(EDITOR_MEASURE_CH.wide);
    for (const [name, width] of Object.entries(EDITOR_MEASURE_CH)) {
      if (name !== "full") expect(width).toContain("var(--tandem-text-scale, 1)");
    }
  });

  it("takes the key before the editor, which has Ctrl+. for superscript", () => {
    start();
    const heard: string[] = [];
    const onKey = (e: Event) => heard.push((e as KeyboardEvent).code);
    document.body.addEventListener("keydown", onKey);
    press("Comma", "."); // French
    press("KeyB", "B");
    document.body.removeEventListener("keydown", onKey);
    expect(heard).toEqual(["KeyB"]);
  });

  it("follows a shortcut the user changed", () => {
    start(new Map([["text-larger", { ctrlOrMeta: true, alt: false, shift: true, code: "KeyU" }]]));
    expect(press("Period", ">")).toBe(false);
    expect(press("KeyU", "U")).toBe(true);
    expect(textPx(createTandemSettings().settings)).toBe(18);
  });

  it("stays put while the key goes to the Markdown source, which has a size of its own", () => {
    start();
    const source = document.createElement("div");
    source.className = "source-view";
    source.append(document.createElement("textarea"));
    document.body.append(source);
    expect(press("Period", ">", {}, source.firstElementChild!)).toBe(false);
    source.remove();
    expect(textPx(loadSettings())).toBe(16);
    expect(readFileSync("src/client/editor/SourceView.svelte", "utf8")).toContain(
      'class="source-view"',
    );
  });

  it("is read out when it changes, not at launch", async () => {
    start();
    const { getByTestId } = render(ViewStatus);
    await tick();
    expect(getByTestId("status-text-size-live").textContent).toBe("");
    press("Period", ">");
    await tick();
    expect(getByTestId("status-text-size-live").textContent).toBe("Text size 18 px");
  });

  it("leaves settings from a newer Tandem alone", () => {
    store({ schemaVersion: 9999, textSize: "m" });
    start();
    press("Period", ">");
    expect(css("--tandem-editor-font-size")).toBe("16px");
  });
});
