/**
 * The selection popup standing above the editor's right-click menu, as Word's small
 * toolbar does. The two live in different parts of the component tree, so what they
 * must agree on is here: the popup offers its element while it takes part, and the
 * menu, which knows both sizes, places both. There is one popup and one menu, so one
 * of these.
 */

import {
  SELECTION_TOOLBAR_MIN_TOP,
  type SelectionToolbarPosition,
} from "../editor/toolbar/selection-toolbar";
import { keyColumnReserve } from "../shell/key-column.js";

class MenuPopup {
  /** The popup, while the menu is open and the popup shows. */
  el = $state.raw<HTMLElement | null>(null);
  /** Where it stands for the menu. It stays after the menu closes, until `release`. */
  place = $state.raw<SelectionToolbarPosition | null>(null);
  /** The menu gave way to a press on the popup, or to Tab, so the popup is in use. */
  pressed = $state(false);
  /** The height to keep for it: a comment being written in it makes it grow. */
  reserve = 0;
  /** Called when the system draws the menu instead: that one can't place the popup. */
  besideSystemMenu: ((x: number, y: number) => void) | null = null;
  /** Called when a right-click brings no menu after all: its popup may appear then. */
  unhold: (() => void) | null = null;

  release(): void {
    this.place = null;
    this.pressed = false;
  }

  /** The room `el` needs. Caught while it still unrolls, it would be measured too small. */
  sizeOf(el: HTMLElement) {
    for (const animation of el.getAnimations?.() ?? []) animation.finish();
    const { width, height } = el.getBoundingClientRect();
    return { width, height: Math.max(height, this.reserve) };
  }
}

export const menuPopup = new MenuPopup();

/** The room the pair has: under the title bar, and for the popup beside the Console keys. */
export function pairWindow() {
  const { innerWidth: width, innerHeight: height } = window;
  return { width, height, top: SELECTION_TOOLBAR_MIN_TOP, popupWidth: width - keyColumnReserve() };
}
