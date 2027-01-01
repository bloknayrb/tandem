/**
 * How a press on a tab becomes a drag, for DocumentTabs' reorder gesture.
 *
 * A mouse drags as soon as it has moved a little. A finger or a pen on a touch screen
 * scrolls the strip with that same move, so there a drag starts by holding still first:
 * the tab lifts, and only then follows. Letting go of a lifted tab that never moved puts
 * it back; held long enough for the system's own long press, it also opens the tab's menu.
 */

/** Shorter than the system's own long press (500 ms), so the lift comes before the menu. */
export const HOLD_MS = 350;
/** A finger that means to stay still wanders this much. */
const HOLD_SLOP_PX = 10;
const DRAG_THRESHOLD_PX = 5;

export type PressMove = "wait" | "drag" | "abandon";

export class TabPress {
  /** The pointer has travelled: what follows is a drag and never a click or a menu. */
  moved = false;
  /** The press lifted the tab by holding still. */
  held = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #x = 0;
  #y = 0;

  start(e: PointerEvent) {
    this.end();
    this.#x = e.clientX;
    this.#y = e.clientY;
  }

  /**
   * The press is one that scrolls: wait for it to hold still. Called on `touchstart`,
   * which is what tells a finger, and a pen that pans, from a pen that acts as a mouse.
   */
  waitForHold(onHold: () => void) {
    if (this.#timer !== undefined || this.moved || this.held) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.held = true;
      onHold();
    }, HOLD_MS);
  }

  /** What this move makes of the press. */
  move(e: PointerEvent): PressMove {
    if (this.moved) return "drag";
    const travel = Math.hypot(e.clientX - this.#x, e.clientY - this.#y);
    if (this.#timer !== undefined) return travel < HOLD_SLOP_PX ? "wait" : "abandon";
    if (travel < (this.held ? HOLD_SLOP_PX : DRAG_THRESHOLD_PX)) return "wait";
    this.moved = true;
    return "drag";
  }

  end() {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.moved = false;
    this.held = false;
  }
}

/**
 * A finished drag may emit a trailing synthetic click that would fire the tab's
 * onclick → switch. Swallow it. A no-move press installs nothing, so plain
 * click-to-switch is unaffected. The setTimeout(0) fallback removes the listener
 * if no click arrives (a drag ending over a different tab often fires no click
 * at all) so it can never eat a later legit click.
 */
export function installClickSuppressor() {
  const suppress = (ev: Event) => {
    ev.stopPropagation();
    ev.preventDefault();
    window.removeEventListener("click", suppress, true);
    clearTimeout(timer);
  };
  window.addEventListener("click", suppress, true);
  const timer = setTimeout(() => window.removeEventListener("click", suppress, true), 0);
}
