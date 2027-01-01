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

it("a menu or a selection made with the keyboard is no finger's, and typing changes nothing", () => {
  stop = installInputMode();
  const body = document.body;
  const key = (k: string) =>
    body.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
  for (const k of ["ContextMenu", "F10", "ArrowRight", "PageDown"]) {
    body.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "touch", bubbles: true }));
    for (const typed of ["a", "Shift", "Enter"]) key(typed);
    expect(lastPressWasTouch()).toBe(true);
    key(k);
    expect(lastPressWasTouch(), k).toBe(false);
  }
});
