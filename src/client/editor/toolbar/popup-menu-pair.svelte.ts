/**
 * The selection popup's side of standing above the right-click menu (Bryan 2026-12-31:
 * "kind of like how it does in Word"). It is the same one popup a selection brings up:
 * a right-click moves it, or brings it up for as long as the menu is open when nothing
 * is selected. The menu places both (`ThemedContextMenu.svelte`).
 *
 * Where the system draws the menu, its place can't be read and nothing says when it
 * closes. There the popup only moves above the clicked line, and only for a selection.
 *
 * Must be called during component initialisation: it creates `$effect`s.
 */

import type { Editor as TiptapEditor } from "@tiptap/core";
import { tick, untrack } from "svelte";
import { menuPopup, pairWindow } from "../../context-menu/menu-popup-pair.svelte";
import { type ClickedLine, placeAboveLine } from "../../context-menu/menu-position";
import { themedMenu } from "../../context-menu/themed-menu.svelte";
import { lastPressWasTouch } from "../../input-mode";
import { isTauriRuntime } from "../../tauri/runtime";
import { createCoalescingTick } from "../../utils/coalescing-tick";
import { onOutsideEvent } from "../../utils/dismiss-outside";
import { clickedLine } from "../context-menu/clicked-line";
import {
  attachSelectionToolbarListener,
  SELECTION_POPUP_HEIGHT_RESERVE,
  scrollMovesSelection,
} from "./selection-toolbar";
import "./selection-popup-touch.css";

/** A system menu is about this tall. With less room under the line it opens upward. */
const SYSTEM_MENU_PX = 400;

export function createPopupMenuPair(opts: {
  editor: () => TiptapEditor | null;
  popupEl: () => HTMLElement | null;
  popupHasFocus: () => boolean;
  /** The popup may show: it is switched on, nothing suppresses it, a document is open. */
  allowed: () => boolean;
  hasSelection: () => boolean;
  /** A right-click: stop any popup that is about to appear at its usual place. */
  hold: () => void;
  /** Bring the popup up for the selection as it is now, if there is one. */
  show: (line: ClickedLine, x: number) => void;
}) {
  const paired = $derived(Boolean(themedMenu.current?.line));
  const onCaret = $derived(
    (paired || menuPopup.pressed) &&
      !opts.hasSelection() &&
      opts.allowed() &&
      opts.editor()?.isEditable === true,
  );
  let touch = $state(false);
  let placing = $state(false);
  const release = () => menuPopup.release();

  $effect(() => {
    const menu = themedMenu.current;
    untrack(() => {
      if (menu?.line) opts.show(menu.line, menu.x);
      else if (!menu && !opts.hasSelection() && !menuPopup.pressed) release();
    });
  });

  $effect(() => {
    const el = paired ? opts.popupEl() : null;
    // Caught while it still unrolls, it would be measured too small.
    for (const animation of el?.getAnimations?.() ?? []) animation.finish();
    menuPopup.el = el;
    return () => {
      menuPopup.el = null;
    };
  });

  // The selection it stood for is gone, by a cut or by typing over it.
  let hadSelection = false;
  $effect(() => {
    const has = opts.hasSelection();
    if (hadSelection && !has && !untrack(() => themedMenu.current)) release();
    hadSelection = has;
  });

  $effect(() => {
    const ed = opts.editor();
    if (!ed) return;
    const dom = ed.view.dom;
    let wait: ReturnType<typeof setTimeout> | undefined;

    async function placeBesideSystemMenu(x: number, y: number) {
      if (!ed || ed.isDestroyed || ed.state.selection.empty) return;
      const line = clickedLine(ed.view, x, y);
      if (!line) return;
      placing = true;
      opts.show(line, x);
      await tick();
      placing = false;
      const popup = opts.popupEl()?.getBoundingClientRect();
      if (popup && window.innerHeight - line.bottom >= SYSTEM_MENU_PX) {
        menuPopup.place = placeAboveLine(line, x, popup, pairWindow());
      }
    }
    // A moment later: the press may still be selecting the word under it.
    const besideSystemMenu = (x: number, y: number) => {
      clearTimeout(wait);
      wait = setTimeout(() => void placeBesideSystemMenu(x, y));
    };
    // In the desktop app, install.ts says when the system draws the menu.
    const onContextMenu = ({ clientX, clientY }: MouseEvent) => {
      opts.hold();
      if (!isTauriRuntime()) besideSystemMenu(clientX, clientY);
    };
    // A key can be in use in it, as when a link is being typed.
    const onResize = () => {
      if (!opts.popupHasFocus()) release();
    };
    // An edit moves the selection's positions too, and the popup made most of those.
    const releaseSoon = createCoalescingTick(release);
    const stopListening = attachSelectionToolbarListener(ed, ({ transaction }) => {
      if (!transaction.docChanged && !themedMenu.current) releaseSoon();
    });
    menuPopup.besideSystemMenu = besideSystemMenu;
    dom.addEventListener("contextmenu", onContextMenu);
    window.addEventListener("resize", onResize);
    return () => {
      clearTimeout(wait);
      menuPopup.besideSystemMenu = null;
      dom.removeEventListener("contextmenu", onContextMenu);
      window.removeEventListener("resize", onResize);
      stopListening();
      release();
    };
  });

  // With nothing selected and the menu gone, it stays only while it is being used.
  $effect(() => {
    const dom = onCaret && !paired ? opts.editor()?.view.dom : null;
    if (!dom) return;
    const stop = onOutsideEvent(opts.popupEl, ["pointerdown", "scroll"], (e) => {
      const goes =
        e.type === "pointerdown" || (scrollMovesSelection(e.target, dom) && !opts.popupHasFocus());
      if (goes) release();
    });
    dom.addEventListener("keydown", release, true);
    return () => {
      stop();
      dom.removeEventListener("keydown", release, true);
    };
  });

  return {
    /** The menu is open under it: it stays solid. */
    get paired() {
      return paired;
    },
    /** It is about to be measured, so it must appear at its full size. */
    get still() {
      return paired || placing;
    },
    /** It shows with nothing selected, for the text about to be typed or the block. */
    get onCaret() {
      return onCaret;
    },
    /** Finger-sized. Settled as it appears, never while it shows (input-mode.ts). */
    get touch() {
      return touch;
    },
    settleSize() {
      touch = lastPressWasTouch();
    },
    release,
    /** The composer opens in it. Give up the place if that is too tight for one. */
    makeRoom() {
      const at = menuPopup.place;
      if (!at) return;
      const { top, height } = pairWindow();
      const fits =
        at.placement === "above"
          ? height - at.bottom - SELECTION_POPUP_HEIGHT_RESERVE >= top
          : at.top + SELECTION_POPUP_HEIGHT_RESERVE <= height;
      if (!fits) menuPopup.place = null;
    },
  };
}
