/**
 * The right-click menus Tandem draws itself (#1370), so they wear the app's
 * theme: the OS can only draw a native menu light or dark.
 *
 * What a menu offers is still decided in Rust, by the spec the native menu is
 * built from (`src-tauri/src/context_menu.rs`). This module holds the one open
 * menu; `ThemedContextMenu.svelte` paints it, and a pick runs the caller's own
 * handler, which re-checks the live target as it does for a native pick.
 */

import type { Platform } from "../editor/context-menu/detect";
import { lastPressWasTouch } from "../input-mode";
import type { ClickedLine } from "./menu-position";

export type EditCommand = "undo" | "redo" | "cut" | "copy" | "paste" | "selectAll";

/** Mirrors Rust's `MenuEntry`. */
export type MenuEntry =
  | { type: "edit"; command: EditCommand }
  | { type: "separator" }
  | { type: "item"; id: string; label: string; enabled: boolean; accelerator?: string }
  | { type: "submenu"; label: string; items: MenuEntry[] };

export interface ThemedMenuRequest {
  /** The right-click: where the menu opens, and which surface it belongs to. */
  event: MouseEvent;
  /** Ask Rust for the entries. A rejection means "use the native menu". */
  load: () => Promise<MenuEntry[]>;
  /** Run a picked item. Bound to this right-click's target, never to a later one. */
  run: (id: string) => void;
  /** Editor menu only: the named clipboard and undo items. */
  edit?: { enabled: (command: EditCommand) => boolean; run: (command: EditCommand) => void };
  /** Put focus back before a pick runs. Default: whatever had it at the right-click. */
  restoreFocus?: () => void;
  /**
   * Editor menu only: the row of text clicked, which the selection popup and the menu
   * then stand around. Read as the menu opens, since the text can move before that.
   */
  line?: () => ClickedLine | null;
  /** The system draws this menu after all. Called just before it does. */
  onNative?: () => void;
}

export interface OpenMenu extends Omit<ThemedMenuRequest, "event" | "load" | "line" | "onNative"> {
  entries: MenuEntry[];
  x: number;
  y: number;
  target: Node;
  line: ClickedLine | null;
  /** A finger opened it, so its rows are finger-sized. */
  touch: boolean;
  restoreFocus: () => void;
}

let current = $state.raw<OpenMenu | null>(null);
/**
 * The newest right-click, until its menu closes or turns out to have nothing to offer.
 * An answer for an older one is dropped.
 */
let latest: { target: Node } | null = null;

export const themedMenu = {
  get current(): OpenMenu | null {
    return current;
  },
  /** A menu is open, or a right-click is still fetching one. */
  get expected(): boolean {
    return latest !== null;
  },
};

/**
 * Whether Tandem draws this menu. High Contrast keeps the system's own menu
 * colors. The editor menu's Paste goes through the clipboard API, whose
 * permission WebView2 (Windows) remembers; elsewhere the native menu stays.
 */
export function usesThemedMenu(surface: "editor" | "tab" | "annotation", platform?: Platform) {
  if (window.matchMedia?.("(forced-colors: active)").matches) return false;
  return surface !== "editor" || platform === "windows";
}

/** The text can be mid-redraw under the click. The menu comes all the same. */
function lineOf({ line }: ThemedMenuRequest) {
  try {
    return line?.() ?? null;
  } catch {
    return null;
  }
}

/** @returns false when the entries could not be had, so the caller can go native. */
export async function openThemedMenu(request: ThemedMenuRequest): Promise<boolean> {
  const { event, load, run, edit } = request;
  const target = event.target as Node;
  const focused = document.activeElement;
  closeThemedMenu();
  // A fresh object per right-click: two on one element are still two.
  const mine = { target };
  latest = mine;
  let entries: MenuEntry[];
  try {
    entries = await load();
  } catch {
    if (mine !== latest) return true;
    latest = null;
    return false;
  }
  // A later right-click, a tab switch or a teardown got in first.
  if (mine !== latest) return true;
  if (entries.length === 0) {
    latest = null;
    return true;
  }
  current = {
    entries,
    x: event.clientX,
    y: event.clientY,
    target,
    line: lineOf(request),
    touch: lastPressWasTouch(),
    run,
    edit,
    restoreFocus:
      request.restoreFocus ??
      (() => {
        if (focused instanceof HTMLElement && focused.isConnected) {
          focused.focus({ preventScroll: true });
        }
      }),
  };
  return true;
}

/** Close the menu and drop any that is still being fetched. */
export function closeThemedMenu(): void {
  latest = null;
  current = null;
}

/** The surface goes away: so does its menu, drawn or on its way, and no other's. */
export function closeThemedMenuIn(surface: Node): void {
  if (latest && surface.contains(latest.target)) closeThemedMenu();
}

export const MENU_CLASS = "tandem-context-menu";

export function isInThemedMenu(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(`.${MENU_CLASS}`) !== null;
}

/** Close, put focus back, THEN act: Rename, Reply and Ask AI move focus themselves. */
export function pickFromThemedMenu(entry: MenuEntry): void {
  const menu = current;
  if (!menu) return;
  closeThemedMenu();
  menu.restoreFocus();
  if (entry.type === "item") menu.run(entry.id);
  else if (entry.type === "edit") menu.edit?.run(entry.command);
}

/** Esc: the menu goes, focus returns, nothing runs. */
export function dismissThemedMenu(): void {
  const menu = current;
  closeThemedMenu();
  menu?.restoreFocus();
}
