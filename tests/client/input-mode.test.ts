// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { installInputMode, lastPressWasTouch } from "../../src/client/input-mode";

let stop = () => {};
afterEach(() => {
  stop();
  vi.useRealTimers();
});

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

it("marks the page once a tap is over, until a mouse moves, presses or scrolls", () => {
  vi.useFakeTimers();
  stop = installInputMode();
  const marked = () => document.documentElement.hasAttribute("data-finger");
  const send = (type: string, pointerType: string) =>
    document.body.dispatchEvent(new PointerEvent(type, { pointerType, bubbles: true }));
  const tap = () => {
    send("pointerdown", "touch");
    send("pointerup", "touch");
    vi.advanceTimersByTime(1000);
  };
  expect(marked()).toBe(false);

  send("pointerdown", "touch");
  send("pointerup", "touch");
  // The click is still to come, and must land where the finger aimed.
  expect(marked()).toBe(false);
  vi.advanceTimersByTime(1000);
  expect(marked()).toBe(true);
  send("pointermove", "touch");
  // The mouse move a tap sends of its own accord.
  document.body.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
  expect(marked()).toBe(true);

  send("pointermove", "mouse");
  expect(marked()).toBe(false);
  tap();
  send("pointerdown", "pen");
  expect(marked()).toBe(false);
  tap();
  document.body.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
  expect(marked()).toBe(false);

  // A mouse that takes over before the tap's wait is up keeps the page.
  send("pointerup", "touch");
  send("pointermove", "mouse");
  vi.advanceTimersByTime(1000);
  expect(marked()).toBe(false);
});

it("keeps the right-click menu off a tap, and not off a long press or a mouse", () => {
  stop = installInputMode();
  const send = (type: string, pointerType = "") => {
    const e = new PointerEvent(type, { pointerType, bubbles: true, cancelable: true });
    document.body.dispatchEvent(e);
    return e;
  };
  const opened = vi.fn();
  document.body.addEventListener("contextmenu", opened);
  const asks = () => {
    opened.mockClear();
    const { defaultPrevented } = send("contextmenu");
    expect(defaultPrevented).toBe(opened.mock.calls.length === 0);
    return !defaultPrevented;
  };

  send("pointerdown", "touch");
  expect(asks(), "a long press").toBe(true);
  send("mousedown");
  expect(asks(), "the middle of a tap").toBe(false);
  send("mouseup");
  expect(asks(), "after it").toBe(true);

  send("mousedown");
  send("pointerdown", "touch"); // that tap never ended
  expect(asks(), "the next long press").toBe(true);

  send("mousedown"); // nor did that one
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", bubbles: true }));
  expect(asks(), "the keyboard").toBe(true);

  send("pointerdown", "touch");
  const right = { button: 2, bubbles: true };
  document.body.dispatchEvent(new MouseEvent("mousedown", right));
  expect(asks(), "a long press sent as the right button").toBe(true);

  send("pointerdown", "mouse");
  send("mousedown");
  expect(asks(), "a right click").toBe(true);
  document.body.removeEventListener("contextmenu", opened);
});
