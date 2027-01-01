<script lang="ts">
import { untrack } from "svelte";
import { onOutsideEvent } from "../utils/dismiss-outside";
import { ESCAPE_OWNER_ATTR } from "../utils/escape-owner";
import { focusablesWithin } from "../utils/focus-trap";
import { focusMenuEntryPoint, handleMenuArrowKeys, menuItems } from "../utils/menuKeys";
import { menuPopup, pairWindow } from "./menu-popup-pair.svelte";
import { menuPosition, pairPosition, submenuPosition } from "./menu-position";
import {
  closeThemedMenu,
  dismissThemedMenu,
  type EditCommand,
  MENU_CLASS,
  type MenuEntry,
  pickFromThemedMenu,
  themedMenu,
} from "./themed-menu.svelte";

/** Mounted once, in AppDialogs; draws the open menu of `themed-menu.svelte.ts`. */
interface Props {
  /** The document on screen. The menu's target is in it, so leaving it closes the menu. */
  documentId?: string | null;
  onClosed?: () => void;
}
const { documentId = null, onClosed }: Props = $props();

type Leaf = Extract<MenuEntry, { type: "edit" | "item" }>;
type Submenu = Extract<MenuEntry, { type: "submenu" }>;

const EDIT_LABELS: Record<EditCommand, { label: string; keys: string }> = {
  undo: { label: "Undo", keys: "Ctrl+Z" },
  redo: { label: "Redo", keys: "Ctrl+Y" },
  cut: { label: "Cut", keys: "Ctrl+X" },
  copy: { label: "Copy", keys: "Ctrl+C" },
  paste: { label: "Paste", keys: "Ctrl+V" },
  selectAll: { label: "Select All", keys: "Ctrl+A" },
};
const SUBMENU_HOVER_MS = 150;

const menu = $derived(themedMenu.current);
let rootEl = $state<HTMLDivElement | null>(null);
let mainEl = $state<HTMLDivElement | null>(null);
let subEl = $state<HTMLDivElement | null>(null);
let submenu = $state.raw<{ entry: Submenu; item: HTMLElement; focus: boolean } | null>(null);
let hoverTimer: ReturnType<typeof setTimeout> | undefined;

function place(el: HTMLElement, at: { left: number; top: number }) {
  el.style.left = `${at.left}px`;
  el.style.top = `${at.top}px`;
}

$effect(() => {
  void documentId;
  untrack(closeThemedMenu);
});
$effect(() => {
  if (menu) return () => onClosed?.();
});

const windowSize = () => ({ width: window.innerWidth, height: window.innerHeight });

// Its own effect: the popup offers itself after the menu mounts, and can change size.
$effect(() => {
  const open = menu;
  const el = mainEl;
  if (!open || !el) return;
  const popup = menuPopup.el;
  const room = pairWindow(); // a resize closes the menu
  const position = () => {
    el.style.maxHeight = ""; // or a list cut short once would never grow back
    const own = el.getBoundingClientRect();
    if (!popup || !open.line) return place(el, menuPosition(open, own, windowSize()));
    const pair = pairPosition(open.line, open.x, popup.getBoundingClientRect(), own, room);
    place(el, pair.menu);
    el.style.maxHeight = `${pair.menu.maxHeight}px`;
    menuPopup.place = pair.popup;
  };
  position();
  if (!popup) return;
  const observer = new ResizeObserver(position);
  observer.observe(popup);
  return () => observer.disconnect();
});

$effect(() => {
  const open = menu;
  const el = mainEl;
  if (!open || !el) return;
  // The container, not the first item: like the native menu, nothing is
  // highlighted until an arrow key or the pointer picks one.
  el.focus({ preventScroll: true });

  // Outside: close and leave focus to whatever was pressed. The popup above the menu
  // takes no focus on a press, so the text gets it back.
  const stopOutside = onOutsideEvent(
    () => rootEl,
    ["pointerdown"],
    ({ target }) => {
      if (target instanceof Node && menuPopup.el?.contains(target)) giveWayToPopup();
      else closeThemedMenu();
    },
  );
  // Only when the text or list under the menu moves away from it. An event
  // alone doesn't say so: one from before the menu can arrive after it.
  const offset = (scroller: Element) => `${scroller.scrollLeft},${scroller.scrollTop}`;
  const offsets = new Map<EventTarget, string>();
  for (let node: Node | null = open.target; node; node = node.parentNode) {
    if (node instanceof Element) offsets.set(node, offset(node));
  }
  const onScroll = ({ target }: Event) => {
    const scroller = target === document ? document.scrollingElement : target;
    if (!(scroller instanceof Element)) return;
    const before = offsets.get(scroller);
    if (before !== undefined && before !== offset(scroller)) closeThemedMenu();
  };
  window.addEventListener("scroll", onScroll, true);
  window.addEventListener("resize", closeThemedMenu);
  window.addEventListener("blur", closeThemedMenu);
  return () => {
    clearTimeout(hoverTimer);
    stopOutside();
    submenu = null;
    window.removeEventListener("scroll", onScroll, true);
    window.removeEventListener("resize", closeThemedMenu);
    window.removeEventListener("blur", closeThemedMenu);
  };
});

$effect(() => {
  if (!submenu || !subEl) return;
  place(
    subEl,
    submenuPosition(
      submenu.item.getBoundingClientRect(),
      subEl.getBoundingClientRect(),
      windowSize(),
    ),
  );
  if (submenu.focus) focusMenuEntryPoint(subEl);
});

/** `ctx:table:insertRowAbove` as a kebab-case test id part. */
const testIdPart = (id: string) =>
  id
    .replace(/^ctx:/, "")
    .replace(/:/g, "-")
    .replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

function leafRow(entry: Leaf) {
  if (entry.type === "edit") {
    return {
      ...EDIT_LABELS[entry.command],
      key: `edit-${testIdPart(entry.command)}`,
      enabled: menu?.edit?.enabled(entry.command) ?? false,
    };
  }
  return {
    label: entry.label,
    keys: entry.accelerator?.replace("CmdOrCtrl", "Ctrl"),
    key: `item-${testIdPart(entry.id)}`,
    enabled: entry.enabled,
  };
}

function openSubmenu(entry: Submenu, item: HTMLElement, focus: boolean) {
  clearTimeout(hoverTimer);
  submenu = { entry, item, focus };
}

function closeSubmenu() {
  submenu?.item.focus({ preventScroll: true });
  submenu = null;
}

/** The pointer rests on a row of the main menu: its submenu opens, another's closes. */
function onRowHover(e: PointerEvent, entry: MenuEntry) {
  const row = e.currentTarget as HTMLElement;
  row.focus({ preventScroll: true });
  clearTimeout(hoverTimer);
  if (submenu?.entry === entry) return;
  hoverTimer = setTimeout(() => {
    submenu = entry.type === "submenu" ? { entry, item: row, focus: false } : null;
  }, SUBMENU_HOVER_MS);
}

/** First-letter jump, from the focused row onward. */
function jumpToLetter(letter: string, list: HTMLElement) {
  const rows = menuItems(list);
  const from = rows.indexOf(document.activeElement as HTMLElement) + 1;
  [...rows.slice(from), ...rows.slice(0, from)]
    .find((row) => row.textContent?.trim().toLowerCase().startsWith(letter))
    ?.focus();
}

function giveWayToPopup() {
  menuPopup.pressed = true;
  dismissThemedMenu();
}

/** The popup above the menu is out of the arrow keys' reach. */
function tabToPopup() {
  const first = menuPopup.el && focusablesWithin(menuPopup.el)[0];
  // Not placed yet, it can't take the focus.
  if (!first || first.checkVisibility?.({ visibilityProperty: true }) === false) return;
  giveWayToPopup();
  first.focus({ preventScroll: true });
}

function onKeyDown(e: KeyboardEvent) {
  const list = (e.target as HTMLElement).closest<HTMLElement>("[role='menu']");
  if (!list) return;
  const inSubmenu = list === subEl;
  if (handleMenuArrowKeys(e)) {
    if (!inSubmenu) submenu = null;
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  // The menu owns the keyboard while it is open, as the native one did.
  if (e.key !== "Enter" && e.key !== " ") e.preventDefault();
  e.stopPropagation();
  if (e.key === "Escape") {
    if (inSubmenu) closeSubmenu();
    else dismissThemedMenu();
  } else if (e.key === "Tab" && !e.shiftKey) {
    tabToPopup();
  } else if (e.key === "ArrowLeft") {
    if (inSubmenu) closeSubmenu();
  } else if (e.key === "ArrowRight") {
    const row = (e.target as HTMLElement).closest<HTMLElement>("[aria-haspopup='menu']");
    row?.click();
  } else if (e.key.length === 1 && e.key !== " ") {
    jumpToLetter(e.key.toLowerCase(), list);
  }
}
</script>

{#snippet rows(entries: MenuEntry[], main: boolean)}
  {#each entries as entry, i (i)}
    {#if entry.type === "separator"}
      <div class="ctx-separator" role="separator"></div>
    {:else if entry.type === "submenu"}
      <button
        type="button"
        class="ctx-item"
        class:open={submenu?.entry === entry}
        role="menuitem"
        tabindex="-1"
        aria-haspopup="menu"
        aria-expanded={submenu?.entry === entry}
        onpointerenter={(e) => onRowHover(e, entry)}
        onclick={(e) => openSubmenu(entry, e.currentTarget, true)}
      >
        <span>{entry.label}</span>
        <span class="ctx-arrow" aria-hidden="true">›</span>
      </button>
    {:else}
      {@const row = leafRow(entry)}
      <button
        type="button"
        class="ctx-item"
        role="menuitem"
        tabindex="-1"
        data-testid={`context-menu-${row.key}`}
        aria-keyshortcuts={row.keys?.replace("Ctrl", "Control")}
        disabled={!row.enabled}
        onpointerenter={(e) => {
          if (main) onRowHover(e, entry);
          else e.currentTarget.focus({ preventScroll: true });
        }}
        onclick={() => pickFromThemedMenu(entry)}
      >
        <span>{row.label}</span>
        {#if row.keys}<span class="ctx-keys" aria-hidden="true">{row.keys}</span>{/if}
      </button>
    {/if}
  {/each}
{/snippet}

{#if menu}
  <!-- The mousedown is cancelled so a press on a row cannot clear the document
       selection the menu is about to act on. -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    bind:this={rootEl}
    class={MENU_CLASS}
    {...{ [ESCAPE_OWNER_ATTR]: "" }}
    onkeydown={onKeyDown}
    onmousedown={(e) => e.preventDefault()}
    oncontextmenu={(e) => e.preventDefault()}
  >
    {#key menu}
      <div
        bind:this={mainEl}
        class="ctx-menu console-menu"
        class:is-touch={menu.touch}
        role="menu"
        aria-label="Context menu"
        tabindex="-1"
        data-testid="context-menu"
      >
        {@render rows(menu.entries, true)}
      </div>
    {/key}
    {#if submenu}
      {#key submenu.entry}
        <div
          bind:this={subEl}
          class="ctx-menu console-menu"
          class:is-touch={menu.touch}
          role="menu"
          aria-label={submenu.entry.label}
          tabindex="-1"
          data-testid="context-submenu"
        >
          {@render rows(submenu.entry.items, false)}
        </div>
      {/key}
    {/if}
  </div>
{/if}

<style>
  /* Above the title bar: the tab strip's own menu opens over it. */
  .ctx-menu {
    position: fixed;
    left: 0;
    top: 0;
    /* Over toasts too: an OS menu is, and a toast arriving must not cover an item. */
    z-index: calc(var(--tandem-z-toast) + 1);
    box-sizing: border-box;
    min-width: 180px;
    max-height: calc(100vh - 16px);
    overflow-y: auto;
    padding: var(--tandem-space-1);
    background: var(--tandem-surface);
    color: var(--tandem-fg);
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-3);
    box-shadow: var(--tandem-shadow-2);
    outline: none;
    user-select: none;
  }
  .ctx-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 24px;
    width: 100%;
    padding: 5px 10px;
    border: none;
    border-radius: var(--tandem-r-2);
    background: transparent;
    color: inherit;
    font: inherit;
    font-size: 13px;
    text-align: left;
    white-space: nowrap;
    cursor: default;
  }
  /* Fixed as the menu opens (input-mode.ts). */
  .is-touch .ctx-item {
    min-height: 40px;
  }
  .ctx-item:focus,
  .ctx-item.open {
    background: var(--tandem-surface-sunk);
    outline: none;
  }
  .ctx-item:focus-visible {
    outline: 1px solid var(--tandem-border-strong);
    outline-offset: -1px;
  }
  .ctx-item:disabled {
    color: var(--tandem-fg-subtle);
    opacity: 0.6;
  }
  .ctx-keys,
  .ctx-arrow {
    color: var(--tandem-fg-subtle);
    font-size: var(--tandem-text-xs);
  }
  .ctx-separator {
    height: 1px;
    margin: 4px 6px;
    background: var(--tandem-border);
  }
</style>
