import { lastPressWasTouch } from "../input-mode";

/**
 * Taller rows in a menu that a finger opened. Decided once, as the menu opens, so no row
 * moves under a finger (input-mode.ts). The sizes are in finger-areas.css.
 */
export function fingerRows(menu: HTMLElement): void {
  menu.classList.toggle("finger-rows", lastPressWasTouch());
}
