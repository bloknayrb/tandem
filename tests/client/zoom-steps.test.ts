import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  changedLevel,
  createWheelSteps,
  nearestLevel,
  ZOOM_LEVELS,
  zoomKey,
  zoomLabel,
} from "../../src/client/zoom/zoom-steps.js";
import { ZOOM_DEFAULT, ZOOM_MAX, ZOOM_MIN } from "../../src/shared/constants.js";
import { editScaleChecked } from "../../src/shared/pmd/edit-scales.js";
import { SRC_FILES } from "../helpers/src-tree.js";

describe("zoom levels", () => {
  it("run from ZOOM_MIN to ZOOM_MAX, each one a scale page editing was checked at", () => {
    expect(ZOOM_LEVELS[0]).toBe(ZOOM_MIN);
    expect(ZOOM_LEVELS.at(-1)).toBe(ZOOM_MAX);
    expect([...ZOOM_LEVELS].sort((a, b) => a - b)).toEqual(ZOOM_LEVELS);
    for (const level of ZOOM_LEVELS) expect(editScaleChecked("msedge", level)).toBe(true);
  });

  it("step up and down, and stay put at either end", () => {
    expect(changedLevel(1, "in")).toBe(1.1);
    expect(changedLevel(1, "out")).toBe(0.9);
    expect(changedLevel(ZOOM_MAX, "in")).toBe(ZOOM_MAX);
    expect(changedLevel(ZOOM_MIN, "out")).toBe(ZOOM_MIN);
    expect(changedLevel(1.75, "reset")).toBe(ZOOM_DEFAULT);
  });

  it("take a level older versions saved to the nearest real one", () => {
    expect([1.3, 0.7, 9, 0, Number.NaN].map(nearestLevel)).toEqual([1.25, 2 / 3, 2, 1, 1]);
    expect(zoomLabel(2 / 3)).toBe("67%");
  });
});

describe("zoomKey", () => {
  const press = (key: string, code: string, mods = "ctrl") =>
    zoomKey({
      key,
      code,
      ctrlKey: mods.includes("ctrl"),
      metaKey: mods.includes("meta"),
      altKey: mods.includes("alt"),
      shiftKey: mods.includes("shift"),
      isComposing: mods.includes("composing"),
    });

  it.each([
    ["=", "Equal", "ctrl", "in"],
    ["+", "Equal", "ctrl shift", "in"],
    ["+", "NumpadAdd", "ctrl", "in"],
    ["=", "Equal", "meta", "in"],
    ["+", "Digit1", "ctrl shift", "in"], // Swiss
    ["-", "Minus", "ctrl", "out"],
    ["_", "Minus", "ctrl shift", "out"],
    ["-", "NumpadSubtract", "ctrl", "out"],
    ["0", "Digit0", "ctrl", "reset"],
    ["0", "Numpad0", "ctrl", "reset"],
    ["à", "Digit0", "ctrl", "reset"], // French
  ])("%s (%s, %s) is %s", (key, code, mods, expected) => {
    expect(press(key, code, mods)).toBe(expected);
  });

  it.each([
    ["=", "Equal", "", "no modifier"],
    ["0", "Digit0", "ctrl alt", "Plain text"],
    ["-", "Digit6", "ctrl", "the sixth tab, on a French keyboard"],
    ["+", "Digit7", "ctrl shift", "a numbered list"],
    ["-", "Minus", "ctrl composing", "an input method"],
    ["s", "KeyS", "ctrl", "save"],
  ])("%s (%s, %s) is not a zoom key: %s", (key, code, mods) => {
    expect(press(key, code, mods)).toBeNull();
  });
});

describe("Ctrl+scroll", () => {
  const scroll = (events: Array<[deltaY: number, timeStamp: number, deltaMode?: number]>) => {
    const step = createWheelSteps();
    return events.map(([deltaY, timeStamp, deltaMode = 0]) =>
      step({ deltaY, deltaMode, timeStamp }),
    );
  };

  it("makes each notch a step at every zoom, which shrinks the distance it reports", () => {
    for (const level of ZOOM_LEVELS) {
      expect(scroll([[-100 / level, 1000]])).toEqual(["in"]);
      expect(scroll([[100 / level, 1000]])).toEqual(["out"]);
    }
    expect(scroll([[1, 1000, 1]])).toEqual(["out"]); // one line
  });

  it("adds up a pinch, and starts again after a pause or a turn", () => {
    expect(
      scroll([
        [-2, 1000],
        [-10, 1016],
        [-10, 1032],
        [-10, 1048],
        [0, 1064],
      ]),
    ).toEqual([null, null, null, "in", null]);
    expect(
      scroll([
        [-2, 1000],
        [-20, 1016],
        [-2, 1500],
        [-20, 1516],
      ]),
    ).toEqual([null, null, null, null]);
    expect(
      scroll([
        [-2, 1000],
        [-20, 1016],
        [20, 1032],
      ]),
    ).toEqual([null, null, null]);
  });

  it.each([4, 22])("makes a step of every slow notch of a wheel that reports %i px", (px) => {
    expect(scroll([0, 1, 2].map((i) => [-px, 1000 + i * 250]))).toEqual(["in", "in", "in"]);
  });

  it("does not take a step for every frame of a fast scroll", () => {
    const frames = Array.from({ length: 13 }, (_, i): [number, number] => [-60, 1000 + i * 16]);
    expect(scroll(frames).filter(Boolean)).toHaveLength(4);
  });
});

describe("one owner of the window's zoom (#2862)", () => {
  it("leaves the native zoom keys off", () => {
    const conf = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf-8"));
    for (const w of conf.app.windows) expect(w.zoomHotkeysEnabled).toBe(false);
  });

  it("is started, shown and allowed", () => {
    expect(SRC_FILES.get("src/client/App.svelte")).toContain("onMount(() => startWebViewZoom(");
    expect(SRC_FILES.get("src/client/status/StatusBar.svelte")).toContain("<ViewStatus />");
    expect(SRC_FILES.get("src/client/status/ViewStatus.svelte")).toContain("<ZoomStatus />");
    const allowed = JSON.parse(readFileSync("src-tauri/capabilities/desktop.json", "utf-8"));
    expect(allowed.permissions).toContain("core:webview:allow-set-webview-zoom");
  });

  it("sets the zoom in one file", () => {
    const callers = [...SRC_FILES].filter(([, text]) => /\bsetZoom\(/.test(text));
    expect(callers.map(([file]) => file)).toEqual(["src/client/zoom/webview-zoom.svelte.ts"]);
  });
});
