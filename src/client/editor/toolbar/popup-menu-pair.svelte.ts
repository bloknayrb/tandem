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
import type { EditorView } from "@tiptap/pm/view";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import { tick, untrack } from "svelte";
import { menuPopup, pairWindow } from "../../context-menu/menu-popup-pair.svelte";
import {
  type ClickedLine,
  EDGE_GAP_PX,
  keepInWindow,
  pairPosition,
  placeAboveLine,
} from "../../context-menu/menu-position";
import { themedMenu } from "../../context-menu/themed-menu.svelte";
import { lastPressWasTouch } from "../../input-mode";
import { isTauriRuntime } from "../../tauri/runtime";
import { createCoalescingTick } from "../../utils/coalescing-tick";
import { onOutsideEvent } from "../../utils/dismiss-outside";
import { clickedLine } from "../context-menu/clicked-line";
import { drawnBox } from "../drawn-box";
import {
  attachSelectionToolbarListener,
  computeSelectionToolbarPosition,
  computeTouchToolbarPosition,
  SELECTION_POPUP_HEIGHT_RESERVE,
  SELECTION_POPUP_TOUCH_FORMAT_HEIGHT,
  type SelectionToolbarPositionArgs,
  scrollMovesSelection,
} from "./selection-toolbar";
import "./selection-popup-touch.css";

/** A system menu is about this tall. With less room under the line it opens upward. */
const SYSTEM_MENU_PX = 400;

/** Whether a click is on the selected words of this row, give or take a few pixels. */
function isOn({ left, right, top, bottom }: ClickedLine, x: number, y: number): boolean {
  const near = EDGE_GAP_PX;
  return x >= left - near && x <= right + near && y >= top - near && y <= bottom + near;
}

/** A selection longer than the window can have both its ends out of sight. */
function selectionShows({ view }: TiptapEditor): boolean {
  const { left, width } = view.dom.getBoundingClientRect();
  return clickedLine(view, { x: left + width / 2, y: window.innerHeight / 2 }) !== null;
}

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
  /** Let the popup that `hold` stopped appear after all, at its usual place. */
  unhold: () => void;
  /** A comment is being written in it. */
  composing: () => boolean;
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
  // The selected rows a finger-sized popup stands clear of.
  let rows: { top: number; bottom: number } | null = null;
  /** The text it belongs to is scrolled out of sight. */
  let away = $state(false);
  /** The text moved while the menu was open. The popup goes along once it closes. */
  let owesFollow = false;
  /** It went along with its words, so its usual place is where they used to be. */
  let followed = false;
  const release = () => {
    away = false;
    owesFollow = false;
    followed = false;
    menuPopup.release();
  };

  /** The document it was asked to follow in: by the next frame another can be open. */
  let followIn: TiptapEditor | null = null;
  /** A right-click stopped a popup that was about to appear, and nothing came instead yet. */
  let held = false;
  const unhold = () => {
    if (held) opts.unhold();
    held = false;
  };

  /**
   * The text moved under it, so it goes along: above the row of the selection's moving
   * end, or under that row where there is no room. It keeps its side-to-side place
   * while that still touches the selected words. With that row out of sight it stays
   * where it is, and is hidden once no selected words are on screen.
   */
  function follow() {
    const ed = opts.editor();
    const el = opts.popupEl();
    if (themedMenu.current) owesFollow = true;
    if (!ed || ed.isDestroyed || ed !== followIn || !el || themedMenu.current) return;
    owesFollow = false;
    const line = clickedLine(ed.view);
    const size = menuPopup.sizeOf(el);
    if (!line) {
      // Hiding it would take the focus from someone who is typing in it.
      away = !opts.popupHasFocus() && !selectionShows(ed);
      const { place } = menuPopup;
      if (place) menuPopup.place = keepInWindow(place, size, pairWindow());
      return;
    }
    away = false;
    followed = true;
    const { left, right } = el.getBoundingClientRect();
    const x = left <= line.right && right >= line.left ? left : line.left;
    const noMenu = { width: 0, height: 0 };
    menuPopup.place = pairPosition(line, x, size, noMenu, pairWindow()).popup;
  }
  // After layout, and after the menu has closed itself for the same resize.
  const followSoon = createCoalescingTick(follow, (then) => {
    followIn = opts.editor();
    requestAnimationFrame(then);
  });

  $effect(() => {
    const menu = themedMenu.current;
    untrack(() => {
      if (menu?.line) {
        menuPopup.pressed = false; // that was for an earlier menu
        held = false;
        away = false;
        opts.show(menu.line, menu.x);
      } else if (!menu) {
        if (!opts.hasSelection() && !menuPopup.pressed) release();
        unhold(); // the row was out of sight, so the menu opened without it
        // A comment in it stood clear of the menu. Under a press it must not move.
        if (!menuPopup.pressed && (owesFollow || opts.composing())) followSoon();
      }
    });
  });

  $effect(() => {
    menuPopup.reserve = opts.composing() ? SELECTION_POPUP_HEIGHT_RESERVE : 0;
  });

  $effect(() => {
    menuPopup.el = paired ? opts.popupEl() : null;
    return () => {
      menuPopup.el = null;
    };
  });

  // The selection it stood for is gone, by a cut or by typing over it.
  let hadSelection = false;
  $effect(() => {
    const has = opts.hasSelection();
    if (hadSelection && !has) {
      menuPopup.pressed = false; // that press was for the selection
      if (!untrack(() => themedMenu.current)) release();
    }
    hadSelection = has;
  });

  // Something took its place, as the find bar does. It must not come back by itself.
  $effect(() => {
    if (!opts.allowed() && !opts.hasSelection()) untrack(release);
  });

  $effect(() => {
    const ed = opts.editor();
    if (!ed) return;
    const dom = ed.view.dom;
    let wait: ReturnType<typeof setTimeout> | undefined;

    async function placeBesideSystemMenu(x: number, y: number) {
      if (!ed || ed.isDestroyed) return;
      if (ed.state.selection.empty) return unhold();
      const line = clickedLine(ed.view, { x, y });
      // Firefox keeps the selection for a right-click on other text. That menu is there.
      if (!line || !isOn(line, x, y)) return unhold();
      placing = true;
      held = false;
      away = false;
      opts.show(line, x);
      await tick();
      placing = false;
      if (ed.isDestroyed || ed !== opts.editor()) return;
      const el = opts.popupEl();
      if (el && window.innerHeight - line.bottom >= SYSTEM_MENU_PX) {
        menuPopup.place = placeAboveLine(line, x, menuPopup.sizeOf(el), pairWindow());
      }
    }
    // A moment later: the press may still be selecting the word under it.
    const besideSystemMenu = (x: number, y: number) => {
      clearTimeout(wait);
      wait = setTimeout(() => {
        wait = undefined;
        void placeBesideSystemMenu(x, y);
      });
    };
    // In the desktop app, install.ts says when the system draws the menu.
    const onContextMenu = ({ clientX, clientY }: MouseEvent) => {
      held = true;
      opts.hold();
      if (!isTauriRuntime()) besideSystemMenu(clientX, clientY);
    };
    // A key can be in use in it, as when a link is being typed. And a comment begun in it
    // may have gone along with its words, away from its usual place.
    const onResize = () => {
      if (opts.popupHasFocus() || opts.composing() || followed) followSoon();
      else release();
    };
    const releaseSoon = createCoalescingTick(release);
    const stopListening = attachSelectionToolbarListener(ed, ({ transaction }) => {
      if (!transaction.docChanged) {
        if (themedMenu.current) return;
        // A comment begun in it goes to the words it is about now.
        if ((opts.composing() || followed) && !ed.state.selection.empty) followSoon();
        else releaseSoon();
        return;
      }
      // An edit moves the selection's positions too. One made with the popup's own keys
      // leaves it where the pointer is, and someone typing in it keeps it still. One from
      // elsewhere, or an undo, moves the text.
      const own = opts.popupHasFocus() || (ed.isFocused && !transaction.getMeta(ySyncPluginKey));
      if (!own) followSoon();
    });
    // The document can turn read-only while the format row shows with nothing selected.
    const onUpdate = () => {
      if (!ed.isEditable && ed.state.selection.empty) releaseSoon();
    };
    menuPopup.besideSystemMenu = besideSystemMenu;
    // On Linux the system's menu can return before that moment is over.
    menuPopup.unhold = () => {
      if (wait === undefined) unhold();
    };
    ed.on("update", onUpdate);
    dom.addEventListener("contextmenu", onContextMenu);
    window.addEventListener("resize", onResize);
    return () => {
      clearTimeout(wait);
      held = false;
      menuPopup.besideSystemMenu = null;
      menuPopup.unhold = null;
      ed.off("update", onUpdate);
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
      rows = null;
    },
    /** Its usual place, for the selection in `view`. */
    position(view: EditorView, args: SelectionToolbarPositionArgs, composing: boolean) {
      if (!untrack(() => touch)) return computeSelectionToolbarPosition(args);
      // A composer keeps its place while the text under it scrolls or is edited.
      if (!composing || !rows) {
        const { from, to } = view.state.selection;
        rows = { top: drawnBox(view, from, to).top, bottom: drawnBox(view, to).bottom };
      }
      const toolbarHeight = composing ? args.toolbarHeight : SELECTION_POPUP_TOUCH_FORMAT_HEIGHT;
      return computeTouchToolbarPosition({ ...args, toolbarHeight }, rows, pairWindow().top);
    },
    /** What it stands by is out of sight, so it is too. */
    get away() {
      return away;
    },
    release,
    follow: followSoon,
    /** The composer opens in it. The place may be too tight, or have left room for a menu. */
    makeRoom() {
      away = false; // or the box couldn't take the focus
      if (menuPopup.place) followSoon();
    },
  };
}
