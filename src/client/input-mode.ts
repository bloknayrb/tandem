/**
 * Whether a finger made the last press. A media query can't say: on a laptop with a
 * touch screen the main pointer is "fine", and `any-pointer: coarse` stays true with
 * the mouse in hand.
 *
 * A surface reads this once, when it opens, and keeps that size until it closes. Never
 * size anything from the live value: a key that grows between the press and the click
 * moves under the finger, and the tap lands on the key beside it.
 */

let finger = false;

export function lastPressWasTouch(): boolean {
  return finger;
}

/** Installed once, in main.ts. A pen is as exact as a mouse. */
export function installInputMode(doc: Document = document): () => void {
  const onPointerDown = (e: PointerEvent) => {
    finger = e.pointerType === "touch";
  };
  doc.addEventListener("pointerdown", onPointerDown, { capture: true, passive: true });
  return () => doc.removeEventListener("pointerdown", onPointerDown, { capture: true });
}
