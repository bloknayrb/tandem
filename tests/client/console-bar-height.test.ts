// @vitest-environment happy-dom

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { consoleBarHeight } from "../../src/client/shell/console-bar-height.js";

let resized = () => {};
beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(run: () => void) {
        resized = run;
      }
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(() => vi.unstubAllGlobals());

const published = () => document.documentElement.style.getPropertyValue("--console-bar-height");

it("publishes the bar's height as it changes, and nothing once the bar is gone", () => {
  let height = 32;
  const bar = document.createElement("div");
  bar.getBoundingClientRect = () => ({ height }) as DOMRect;
  const corner = bar.appendChild(document.createElement("span"));
  document.body.append(bar);

  const { destroy } = consoleBarHeight(corner);
  expect(published()).toBe("32px");
  height = 103.6;
  resized();
  expect(published()).toBe("104px");
  destroy();
  expect(published()).toBe("");
});

it("keeps a newer bar's height when the older one goes", () => {
  const mount = (height: number) => {
    const bar = document.createElement("div");
    bar.getBoundingClientRect = () => ({ height }) as DOMRect;
    const corner = bar.appendChild(document.createElement("span"));
    document.body.append(bar);
    return consoleBarHeight(corner);
  };
  const older = mount(32);
  const newer = mount(70);
  older.destroy();
  expect(published()).toBe("70px");
  newer.destroy();
  expect(published()).toBe("");
});
