import { afterEach, describe, expect, it, vi } from "vitest";
import { onOutsideEvent } from "../../src/client/utils/dismiss-outside.js";

describe("onOutsideEvent", () => {
  let stop = () => {};
  const press = () => new MouseEvent("mousedown", { bubbles: true });

  afterEach(() => {
    stop();
    Reflect.deleteProperty(window, "event");
  });

  it("ignores the press it was subscribed during, and only that one", () => {
    const onOutside = vi.fn();
    const popup = document.createElement("div");
    const opening = press();
    // happy-dom has no window.event. The real browser's is exercised by
    // tests/e2e/formatting-bar-popovers.spec.ts.
    Object.defineProperty(window, "event", { value: opening, configurable: true });
    stop = onOutsideEvent(() => popup, ["mousedown"], onOutside, { capture: false });

    document.body.dispatchEvent(opening);
    expect(onOutside).not.toHaveBeenCalled();
    document.body.dispatchEvent(press());
    expect(onOutside).toHaveBeenCalledTimes(1);
  });
});
