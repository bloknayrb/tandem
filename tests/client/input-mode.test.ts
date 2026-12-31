// @vitest-environment happy-dom
import { afterEach, expect, it } from "vitest";
import { installInputMode, lastPressWasTouch } from "../../src/client/input-mode";

let stop = () => {};
afterEach(() => stop());

it("follows the last press, and counts a pen with the mouse", () => {
  stop = installInputMode();
  const press = (pointerType: string) =>
    document.body.dispatchEvent(new PointerEvent("pointerdown", { pointerType, bubbles: true }));
  expect(lastPressWasTouch()).toBe(false);
  press("touch");
  expect(lastPressWasTouch()).toBe(true);
  press("mouse");
  expect(lastPressWasTouch()).toBe(false);
  press("touch");
  press("pen");
  expect(lastPressWasTouch()).toBe(false);
});
