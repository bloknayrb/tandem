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

/** Installed once, in main.ts. A pen is as exact as a mouse. */
export function installInputMode(doc: Document = document): () => void {
  const onPointerDown = (e: PointerEvent) => {
    finger = e.pointerType === "touch";
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (KEYBOARD_IN_USE.test(e.key)) finger = false;
  };
  doc.addEventListener("pointerdown", onPointerDown, { capture: true, passive: true });
  doc.addEventListener("keydown", onKeyDown, { capture: true, passive: true });
  return () => {
    doc.removeEventListener("pointerdown", onPointerDown, { capture: true });
    doc.removeEventListener("keydown", onKeyDown, { capture: true });
  };
}
