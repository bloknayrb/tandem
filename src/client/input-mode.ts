/**
 * Whether a finger, and not the mouse or the keyboard, was used last. A media query can't say: on a laptop with a
 * touch screen the main pointer is "fine", and `any-pointer: coarse` stays true with
 * the mouse in hand.
 *
 * A surface reads this once, when it opens, and keeps that size until it closes. Never
 * size anything from the live value: a key that grows between the press and the click
 * moves under the finger, and the tap lands on the key beside it.
 */

let finger = false;

/** Keys that open a menu or, with Shift, select text. An on-screen keyboard seldom has them. */
const KEYBOARD_IN_USE = /^(ContextMenu|F10|Arrow.*|Home|End|Page.*)$/;

export function lastPressWasTouch(): boolean {
  return finger;
}

/**
 * In the Windows app, a double tap that selects a word also asks for the right-click
 * menu, between that tap's `mousedown` and `mouseup` (seen in WebView2, 2027-01-01). The
 * menu covered the word, and opening it lost the selection. A long press, which is how a
 * finger asks for the menu, sends no `mousedown` first.
 */
function keepMenuOffTaps(doc: Document): () => void {
  let inTap = false;
  const onPress = (e: Event) => {
    inTap = e.type === "mousedown" && (e as MouseEvent).button === 0 && finger;
  };
  const onContextMenu = (e: Event) => {
    if (!inTap) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  const presses = ["pointerdown", "mousedown", "mouseup", "keydown"] as const;
  for (const type of presses) doc.addEventListener(type, onPress, { capture: true, passive: true });
  doc.addEventListener("contextmenu", onContextMenu, true);
  return () => {
    for (const type of presses) doc.removeEventListener(type, onPress, true);
    doc.removeEventListener("contextmenu", onContextMenu, true);
  };
}

/** Longer than the click that follows a finger's lift, so nothing moves under that click. */
const AFTER_CLICK_MS = 400;

/**
 * Installed once, in main.ts. A pen is as exact as a mouse.
 *
 * Also keeps `data-finger` on the page while a finger is the last thing used. It comes on
 * after a tap has ended and goes with the mouse's first move. It may only widen an area
 * nobody sees, which then never costs the mouse anything, or show what a mouse would
 * uncover by hovering. Whatever changes the size or place of something must follow the
 * rule above instead.
 */
export function installInputMode(doc: Document = document): () => void {
  const removeTapMenuGuard = keepMenuOffTaps(doc);
  const root = doc.documentElement;
  let inUse = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const setInUse = (next: boolean) => {
    clearTimeout(timer);
    if (next === inUse) return;
    inUse = next;
    root.toggleAttribute("data-finger", next);
  };
  // No mouse here at all: the first touch gets the wider areas too.
  setInUse(doc.defaultView?.matchMedia?.("(hover: none)").matches ?? false);

  const onPointerDown = (e: PointerEvent) => {
    finger = e.pointerType === "touch";
    if (!finger) setInUse(false);
  };
  const onPointerEnd = (e: PointerEvent) => {
    if (e.pointerType !== "touch") return;
    clearTimeout(timer);
    timer = setTimeout(() => setInUse(true), AFTER_CLICK_MS);
  };
  // Pointer moves only: a tap also sends a mouse move, and no mouse made that one.
  const onPointerMove = (e: PointerEvent) => {
    if (e.pointerType !== "touch") setInUse(false);
  };
  // A touchpad scrolls without moving the pointer.
  const onWheel = () => setInUse(false);
  const onKeyDown = (e: KeyboardEvent) => {
    if (KEYBOARD_IN_USE.test(e.key)) finger = false;
  };

  const options = { capture: true, passive: true };
  doc.addEventListener("pointerdown", onPointerDown, options);
  doc.addEventListener("pointerup", onPointerEnd, options);
  doc.addEventListener("pointercancel", onPointerEnd, options);
  doc.addEventListener("pointermove", onPointerMove, options);
  doc.addEventListener("wheel", onWheel, options);
  doc.addEventListener("keydown", onKeyDown, options);
  return () => {
    removeTapMenuGuard();
    setInUse(false);
    doc.removeEventListener("pointerdown", onPointerDown, options);
    doc.removeEventListener("pointerup", onPointerEnd, options);
    doc.removeEventListener("pointercancel", onPointerEnd, options);
    doc.removeEventListener("pointermove", onPointerMove, options);
    doc.removeEventListener("wheel", onWheel, options);
    doc.removeEventListener("keydown", onKeyDown, options);
  };
}
