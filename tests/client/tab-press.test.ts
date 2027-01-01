import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HOLD_MS, installClickSuppressor, TabPress } from "../../src/client/tabs/tab-press";

const at = (x: number) => ({ clientX: x, clientY: 0 }) as PointerEvent;

let press: TabPress;
const onHold = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  onHold.mockClear();
  press = new TabPress();
});
afterEach(() => vi.useRealTimers());

function touch(x: number) {
  press.start(at(x));
  press.waitForHold(onHold);
}

it("a mouse, or a pen that sends no touches, drags once it has moved 5px", () => {
  press.start(at(0));
  vi.advanceTimersByTime(HOLD_MS * 2);
  expect(press.move(at(4))).toBe("wait");
  expect(press.move(at(5))).toBe("drag");
  // It is a drag from here on, back at the start too.
  expect(press.move(at(0))).toBe("drag");
});

it("a finger that moves before the hold is scrolling", () => {
  touch(0);
  expect(press.move(at(9))).toBe("wait");
  expect(press.move(at(10))).toBe("abandon");
  press.end();
  vi.advanceTimersByTime(HOLD_MS);
  expect(onHold).not.toHaveBeenCalled();
});

it("a held finger lifts, and drags only once it really moves", () => {
  touch(0);
  vi.advanceTimersByTime(HOLD_MS);
  expect(onHold).toHaveBeenCalledOnce();
  expect(press.held).toBe(true);
  expect(press.move(at(9))).toBe("wait");
  expect(press.moved).toBe(false);
  expect(press.move(at(10))).toBe("drag");
  expect(press.moved).toBe(true);
});

it("a second touch on a lifted tab does not lift it again", () => {
  touch(0);
  vi.advanceTimersByTime(HOLD_MS);
  press.waitForHold(onHold);
  vi.advanceTimersByTime(HOLD_MS);
  expect(onHold).toHaveBeenCalledOnce();
});

it("a new press starts clean", () => {
  touch(0);
  vi.advanceTimersByTime(HOLD_MS);
  press.move(at(50));
  press.start(at(50));
  expect([press.moved, press.held]).toEqual([false, false]);
  expect(press.move(at(52))).toBe("wait");
});

it("a click after a drag that Escape cancelled is swallowed, and never a later press's", () => {
  const clicked = vi.fn();
  document.body.addEventListener("click", clicked);
  const send = (type: string) =>
    document.body.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
  installClickSuppressor({ stillDown: true });
  send("pointerup");
  send("click");
  expect(clicked).not.toHaveBeenCalled();

  installClickSuppressor({ stillDown: true }); // and the release never comes
  for (const type of ["pointerdown", "pointerup", "click"]) send(type);
  expect(clicked).toHaveBeenCalledTimes(1);

  installClickSuppressor({ stillDown: true }); // nor here, and then a key clicks a button
  const key = (k: string) =>
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
  key("Escape");
  send("click");
  expect(clicked).toHaveBeenCalledTimes(1);
  installClickSuppressor({ stillDown: true });
  key("Enter");
  send("click");
  expect(clicked).toHaveBeenCalledTimes(2);
  document.body.removeEventListener("click", clicked);
});
