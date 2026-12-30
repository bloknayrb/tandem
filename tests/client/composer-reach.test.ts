// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { composerReach } from "../../src/client/actions/composerReach";

const published = () => document.documentElement.style.getPropertyValue("--tandem-composer-reach");

afterEach(() => vi.unstubAllGlobals());

describe("composerReach", () => {
  it("measures from the bottom of the window, not the box alone", () => {
    let resized = () => {};
    const disconnect = vi.fn();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          resized = cb;
        }
        observe() {}
        disconnect = disconnect;
      },
    );
    vi.stubGlobal("innerHeight", 900);
    vi.stubGlobal("innerWidth", 1440);
    const node = document.createElement("div");
    document.body.append(node);
    // 82px of status bar under the box.
    let height = 48;
    let right = 1300;
    node.getBoundingClientRect = () => ({ top: 900 - 82 - height, height, right }) as DOMRect;

    const action = composerReach(node);
    expect(published()).toBe("130px");
    height = 113;
    resized();
    expect(published()).toBe("195px");
    // On the left it is out of the notices' way.
    right = 300;
    resized();
    expect(published()).toBe("0px");
    right = 1300;
    // A hidden panel has no box to stay clear of.
    height = 0;
    resized();
    expect(published()).toBe("0px");
    action.destroy();
    expect(published()).toBe("");
    expect(disconnect).toHaveBeenCalledOnce();
  });
});
