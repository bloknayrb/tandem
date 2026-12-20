<script lang="ts">
import { isTauriRuntime } from "@client/cowork/cowork-helpers.js";
import type { Window as TauriWindow } from "@tauri-apps/api/window";
import { onDestroy, onMount, type Snippet } from "svelte";
import type { TandemMode } from "../../shared/types";
import ModeToggle from "../editor/toolbar/ModeToggle.svelte";
import { type ThemePreference } from "../hooks/useTandemSettings.svelte";
import { onOutsideEvent } from "../utils/dismiss-outside";
import { focusMenuEntryPoint, handleMenuArrowKeys } from "../utils/menuKeys";
import { brandMenuThemeOptions } from "./theme-options";

interface Props {
  /**
   * Optional center cluster, rendered between brand and actions. The wrap
   * sits outside the surrounding drag region so interactive children stay
   * clickable.
   */
  center?: Snippet;
  /** Current Tandem collaboration mode. */
  tandemMode?: TandemMode;
  onModeChange?: (mode: TandemMode) => void;
  /** Theme preference (rendered with a checkmark in the brand menu). */
  theme?: ThemePreference;
  /** Set theme directly — wired from the brand menu's Color scheme section. */
  onSetTheme?: (theme: ThemePreference) => void;
  /** Open Help modal. */
  onOpenHelp?: () => void;
  /** Open Settings (the consolidated modal). */
  onOpenSettings?: () => void;
  /** Bindable settings button reference (used for keyboard shortcut anchoring). */
  settingsBtn?: HTMLButtonElement | null;
  /**
   * Whether a Tauri updater event has fired and not yet been acknowledged
   * (issue #660, D6 sub-piece). Renders a small dot on the gear icon. Driven
   * by `createUpdateAvailable()`; non-Tauri builds never render the dot
   * regardless of this prop (the hook returns `false` outside Tauri AND the
   * dot is wrapped in an `{#if isTauriRuntime()}` guard below).
   */
  updateAvailable?: boolean;
  /**
   * Name of the local model chat is set to (#1123, ADR-039 Label decision
   * L2). App passes it only while chat is set to the local model, the
   * licence does not refuse AI, the saved list has loaded and the saved
   * Default is an enabled local model (`resolveDefaultModelChip`), and `null`
   * while `BYO_MODELS_ENABLED` is off. When set, the title bar renders
   * a small chip with the name that opens Settings → Models on click; its
   * hover and accessible text say chat is set to that model. `null` /
   * `undefined` renders no chip.
   */
  defaultModelLabel?: string | null;
  /** Click handler for the default-model chip. Receives no args. */
  onOpenModelsSettings?: () => void;
}

let {
  center,
  tandemMode,
  onModeChange,
  theme = "system",
  onSetTheme,
  onOpenHelp,
  onOpenSettings,
  settingsBtn = $bindable(null),
  updateAvailable = false,
  defaultModelLabel = null,
  onOpenModelsSettings,
}: Props = $props();

let win = $state<TauriWindow | null>(null);
let isMaximized = $state(false);
let cleanupListeners: (() => void)[] = [];
// Tracks whether the component is still mounted so async `onMount` steps that
// resolve after `onDestroy` skip state writes and self-clean any listeners
// that were registered post-unmount.
let mounted = true;

onMount(async () => {
  if (!isTauriRuntime()) return;
  try {
    const [{ invoke }, { getCurrentWindow }] = await Promise.all([
      import("@tauri-apps/api/core"),
      import("@tauri-apps/api/window"),
    ]);
    if (!mounted) return;

    // Re-run decorum overlay setup now that the WebView page is loaded.
    // create_overlay_titlebar() injects JS hit-test logic cleared on navigation;
    // calling post-load keeps it alive so button clicks reach the WebView.
    // Failure leaves clicks landing on HTCAPTION (the OS treats them as drag);
    // log at error level so it's visible alongside the disabled-controls signal.
    await invoke("setup_overlay_titlebar").catch((e: unknown) => {
      console.error("[TitleBar] setup_overlay_titlebar failed:", e);
    });
    if (!mounted) return;

    const currentWin = getCurrentWindow();
    win = currentWin;
    isMaximized = await currentWin.isMaximized();
    if (!mounted) return;

    const unlistenResize = await currentWin.onResized(async () => {
      try {
        isMaximized = await currentWin.isMaximized();
      } catch (e) {
        console.warn("[TitleBar] isMaximized check failed on resize:", e);
      }
    });
    if (!mounted) {
      unlistenResize();
      return;
    }
    cleanupListeners.push(unlistenResize);

    const unlistenMove = await currentWin.onMoved(async () => {
      try {
        isMaximized = await currentWin.isMaximized();
      } catch (e) {
        console.warn("[TitleBar] isMaximized check failed on move:", e);
      }
    });
    if (!mounted) {
      unlistenMove();
      return;
    }
    cleanupListeners.push(unlistenMove);
  } catch (e) {
    console.error("[TitleBar] Window API initialization failed:", e);
  }
});

onDestroy(() => {
  mounted = false;
  cleanupListeners.forEach((fn) => fn());
});

async function minimize() {
  try {
    await win?.minimize();
  } catch (e) {
    console.error("[TitleBar] minimize failed:", e);
  }
}

async function toggleMaximize() {
  try {
    await win?.toggleMaximize();
  } catch (e) {
    console.error("[TitleBar] toggleMaximize failed:", e);
  }
}

async function closeWindow() {
  try {
    await win?.close();
  } catch (e) {
    console.error("[TitleBar] close failed:", e);
  }
}

let brandMenuOpen = $state(false);
let brandMenuEl = $state<HTMLDivElement | null>(null);

$effect(() => {
  if (!brandMenuOpen) return;
  return onOutsideEvent(
    () => brandMenuEl ?? settingsBtn,
    ["mousedown"],
    () => {
      closeBrandMenu();
    },
  );
});

function toggleBrandMenu() {
  brandMenuOpen = !brandMenuOpen;
}

// Focus enters the menu on open. Without this the first arrow press is a no-op:
// focus is still on the brand button, which sits OUTSIDE the popover carrying
// the keydown handler.
$effect(() => {
  if (brandMenuOpen) focusMenuEntryPoint(brandMenuEl);
});

// Single close path, so focus never strands. The new focus-in effect above puts
// focus on a menu item, and every dismissal unmounts the element holding it —
// which leaves `document.activeElement` on <body>, so the next Tab restarts at
// the top of the document (the same defect this branch fixed for CommandPalette).
//
// The containment check is what keeps this from becoming a focus thief: an
// outside mousedown fires BEFORE the browser's own focus transfer, so if the
// user clicked something focusable we must not override where they are heading.
// Restore only when focus is still ours to move.
function closeBrandMenu() {
  const ours =
    (!!brandMenuEl && brandMenuEl.contains(document.activeElement)) ||
    document.activeElement === document.body ||
    document.activeElement === null;
  brandMenuOpen = false;
  if (ours) settingsBtn?.focus();
}

function handleBrandMenuKey(e: KeyboardEvent) {
  if (handleMenuArrowKeys(e)) return;
  if (e.key === "Escape") {
    e.stopPropagation();
    closeBrandMenu();
  }
}

function selectTheme(t: ThemePreference) {
  onSetTheme?.(t);
  closeBrandMenu();
}

function chooseSettings() {
  onOpenSettings?.();
  closeBrandMenu();
}

function chooseHelp() {
  onOpenHelp?.();
  closeBrandMenu();
}
</script>

<!-- Root carries the drag region; interactive descendants opt back out
     with `data-tauri-drag-region="false"` (Tauri 2 inverse-opt-out pattern)
     so every non-button pixel is a window grab surface. -->
<div class="title-bar" data-testid="title-bar" data-tauri-drag-region role="banner">
  <div class="title-bar-left">
    <button
      bind:this={settingsBtn}
      type="button"
      class="brand-btn"
      data-testid="titlebar-brand-menu"
      data-tauri-drag-region="false"
      aria-label="Tandem menu"
      aria-haspopup="menu"
      aria-expanded={brandMenuOpen}
      onclick={toggleBrandMenu}
    >
      <img class="brand-mark" src="/logo.png" alt="" width="32" height="32" />
      {#if isTauriRuntime() && updateAvailable}
        <span
          class="titlebar-settings-dot"
          data-testid="titlebar-update-available-dot"
          aria-hidden="true"
        ></span>
      {/if}
    </button>
    {#if brandMenuOpen}
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div
        bind:this={brandMenuEl}
        class="brand-menu tandem-floating-pill"
        data-testid="titlebar-brand-menu-popover"
        data-tauri-drag-region="false"
        role="menu"
        tabindex="-1"
        aria-label="Tandem menu"
        onkeydown={handleBrandMenuKey}
      >
        {#if onSetTheme}
          <div class="brand-menu-heading">Color scheme</div>
          <div class="brand-theme-grid" role="group" aria-label="Color scheme">
            {#each brandMenuThemeOptions(theme) as opt (opt.value)}
              <button
                type="button"
                class="brand-theme-sw"
                class:on={theme === opt.value}
                data-testid="brand-menu-theme-{opt.value}"
                data-theme-swatch={opt.value}
                role="menuitemradio"
                aria-checked={theme === opt.value}
                onclick={() => selectTheme(opt.value)}
              >
                <span class="brand-theme-dot" aria-hidden="true"></span>
                <span class="brand-theme-label">{opt.label}</span>
              </button>
            {/each}
          </div>
          {#if onOpenSettings || onOpenHelp}
            <div class="brand-menu-divider" role="separator"></div>
          {/if}
        {/if}
        {#if onOpenSettings}
          <button
            type="button"
            class="brand-menu-item"
            data-testid="brand-menu-settings"
            role="menuitem"
            onclick={chooseSettings}
          >
            <span>Settings…</span>
            <kbd class="brand-menu-kbd">Ctrl+,</kbd>
          </button>
        {/if}
        {#if onOpenHelp}
          <button
            type="button"
            class="brand-menu-item"
            data-testid="brand-menu-shortcuts"
            role="menuitem"
            onclick={chooseHelp}
          >
            <span>Keyboard Shortcuts</span>
            <kbd class="brand-menu-kbd">?</kbd>
          </button>
        {/if}
      </div>
    {/if}
  </div>

  <div class="title-bar-spacer title-bar-spacer-fixed" data-tauri-drag-region></div>

  {#if center}
    <!-- `deep` (not bare, not "false"): the tab strip now spans most of the
         titlebar, so the empty area right of the last tab has to stay window-drag
         surface or dragging the app by its titlebar mostly stops working. A bare
         attribute only fires when the element IS the event target, which wouldn't
         cover DocumentTabs' inner boxes; `deep` covers every descendant, and
         Tauri's walk short-circuits on interactive elements (tags, roles in
         {button, link, menuitem, tab, …}, `tabindex != -1`) — so tab pills
         (role="tab" + tabindex=0), the "+" button and the rename input all block
         it before it reaches here. The two non-interactive containers that would
         otherwise become drag handles opt out explicitly inside DocumentTabs. -->
    <div class="title-bar-center" data-tauri-drag-region="deep">
      {@render center()}
    </div>
  {/if}

  <div class="title-bar-spacer" data-tauri-drag-region></div>

  <div class="title-bar-actions">
    {#if defaultModelLabel && onOpenModelsSettings}
      <button
        type="button"
        class="model-chip"
        data-testid="titlebar-default-model"
        aria-label={`Chat is set to your local model: ${defaultModelLabel}. Open Settings → Models.`}
        title={`Chat is set to your local model: ${defaultModelLabel}`}
        onclick={onOpenModelsSettings}
      >
        <span class="model-chip-dot" aria-hidden="true"></span>
        <span class="model-chip-label">{defaultModelLabel}</span>
      </button>
    {/if}
  </div>

  <!-- Keep the collaboration toggle immediately beside the native window
       controls. Dynamic titlebar content lives to its left, so Connect/Restart,
       source-view eligibility, and document format can no longer move this
       control's bounding box. -->
  {#if tandemMode && onModeChange}
    <div
      class="title-bar-mode"
      class:native-window-row={isTauriRuntime()}
      data-tauri-drag-region="false"
    >
      <ModeToggle {tandemMode} {onModeChange} />
    </div>
  {/if}

  {#if isTauriRuntime()}
    <div class="title-bar-spacer-sm" data-tauri-drag-region></div>
    <div class="title-bar-controls" data-tauri-drag-region="false">
      <button
        type="button"
        class="title-bar-btn"
        aria-label="Minimize"
        disabled={win === null}
        onclick={minimize}
      >
        <svg
          width="10"
          height="1"
          viewBox="0 0 10 1"
          aria-hidden="true"
          focusable="false"
        >
          <rect width="10" height="1" fill="currentColor" />
        </svg>
      </button>
      <button
        type="button"
        class="title-bar-btn"
        aria-label={isMaximized ? "Restore" : "Maximize"}
        disabled={win === null}
        onclick={toggleMaximize}
      >
        {#if isMaximized}
          <svg
            width="10"
            height="10"
            viewBox="0 0 10 10"
            aria-hidden="true"
            focusable="false"
          >
            <path
              d="M3 0H10V7H7V10H0V3H3V0ZM3 3H1V9H6V7H3V3ZM4 1V6H9V1H4Z"
              fill="currentColor"
            />
          </svg>
        {:else}
          <svg
            width="10"
            height="10"
            viewBox="0 0 10 10"
            aria-hidden="true"
            focusable="false"
          >
            <path d="M0 0H10V10H0V0ZM1 2V9H9V2H1Z" fill="currentColor" />
          </svg>
        {/if}
      </button>
      <button
        type="button"
        class="title-bar-btn title-bar-close"
        aria-label="Close"
        disabled={win === null}
        onclick={closeWindow}
      >
        <svg
          width="10"
          height="10"
          viewBox="0 0 10 10"
          aria-hidden="true"
          focusable="false"
        >
          <path
            d="M1 0L0 1L4 5L0 9L1 10L5 6L9 10L10 9L6 5L10 1L9 0L5 4L1 0Z"
            fill="currentColor"
          />
        </svg>
      </button>
    </div>
  {/if}
</div>

<style>
  /* 3-cluster floating chrome: brand left, center snippet (DocumentTabs),
     actions right. Transparent so each cluster reads as floating over the
     canvas. */
  .title-bar {
    display: flex;
    align-items: center;
    padding: 14px 14px 4px;
    box-sizing: border-box;
    background: transparent;
    user-select: none;
    flex-shrink: 0;
  }

  /* `position: relative` anchors the absolutely-positioned brand-menu. */
  .title-bar-left {
    position: relative;
    display: flex;
    align-items: center;
    flex-shrink: 0;
  }

  /* Right-of-center gutter. `flex-grow: 0` — the slack belongs to the tab
     strip, not to this spacer (see `.title-bar-center`). The basis is a
     visual gap, but `flex-shrink: 1` + the smaller `min-width` lets it
     collapse under pressure so a narrow window spends its last pixels on
     tabs rather than on empty space. */
  .title-bar-spacer {
    flex: 0 1 var(--tandem-space-5);
    min-width: var(--tandem-space-2);
    /* Stretch to the title-bar's full content height so the drag region
       actually has a hit area; an empty div under flex `align-items: center`
       collapses to 0px tall otherwise. */
    align-self: stretch;
  }

  /* Left-of-center spacer: a rigid gap so the tab strip left-justifies
     against the brand cluster. Overrides the base rule's flex shorthand; the
     base rule's `min-width` still cascades in but can never bind, because
     `flex-shrink: 0` stops this box shrinking below its basis at all. */
  .title-bar-spacer-fixed {
    flex: 0 0 var(--tandem-space-3);
  }

  .title-bar-spacer-sm {
    flex: 0 0 var(--tandem-space-4);
  }


  /* The tab strip owns every pixel between the brand and actions clusters.
     This is the row's only `flex-grow: 1` item, so it takes all positive
     free space. It is also the only item that can keep shrinking indefinitely
     (`.title-bar-left` / `.title-bar-actions` are `flex-shrink: 0`, and the
     right spacer floors at its own `min-width`), so `min-width: 0` is what
     lets it absorb the remaining negative free space — which is why the
     actions cluster can never be pushed off-screen. DocumentTabs still handles
     its own horizontal scroll once the tabs outgrow whatever width lands here.
     `z-index` lifts the tab strip above tauri-plugin-decorum's overlay
     drag-region so clicks on tab pills aren't intercepted. */
  .title-bar-center {
    display: flex;
    align-items: center;
    flex: 1 1 auto;
    min-width: 0;
    position: relative;
    z-index: var(--tandem-z-titlebar);
  }

  /* The Tandem icon IS the menu trigger — no chrome around it.
     40×40 hit box with the 32×32 logo centered inside; the -10px
     negative margins keep the logo's optical center at the same
     titlebar coordinate it had when the box was 32×32 with -6px
     margins (so the rest of the title-bar rhythm is unaffected).
     Hover/active use transform scale on the logo (not a background
     fill) so the icon itself feels interactive without a chip ring. */
  .brand-btn {
    position: relative;
    /* Lift above decorum's injected titlebar overlay. tauri-plugin-decorum's
       titlebar.js appends a fixed `[data-tauri-decorum-tb]` strip (top:0,
       height:32px, z-index:100) whose child is a full-width
       `data-tauri-drag-region`. The brand button's `-10px` top margin pulls it
       up to y≈8, so its top ~24px sits UNDER that strip and clicks there land on
       the drag region (the OS treats them as a window-drag) instead of the
       button — only its bottom strip below y=32 stays clickable. Decorum's own
       window controls live at the top-RIGHT, so lifting this top-LEFT button to
       the titlebar layer (99999 > 100, still < the 100000 above-titlebar modal
       layer) clears the drag strip without covering them. Ancestors create no
       stacking context, so this competes directly with the decorum overlay at
       the root level. */
    z-index: var(--tandem-z-titlebar);
    display: inline-grid;
    place-items: center;
    width: 40px;
    height: 40px;
    padding: 0;
    margin: -10px 0 0 -10px;
    border: none;
    background: transparent;
    color: var(--tandem-fg);
    cursor: pointer;
    -webkit-tap-highlight-color: transparent;
  }

  .brand-btn :global(.brand-mark) {
    transition: transform 140ms ease;
  }

  /* The mark's hover/press scale is decoration, not state feedback — reduced
     motion jumps straight to the scaled size. The guard mirrors the target
     selector verbatim, which is why it carries two `:global()`s: the inner one
     is the shape the `.brand-mark` rules here already use, and the outer one is
     the body class, so only `.brand-btn` takes the component hash. */
  :global(body.tandem-reduce-motion) .brand-btn :global(.brand-mark) {
    transition: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .brand-btn :global(.brand-mark) {
      transition: none;
    }
  }

  .brand-btn:hover :global(.brand-mark) {
    transform: scale(1.12);
  }

  .brand-btn:active :global(.brand-mark) {
    transform: scale(0.96);
  }

  .brand-btn:focus-visible {
    outline: 2px solid var(--tandem-accent);
    outline-offset: 2px;
    border-radius: var(--tandem-r-pill);
  }

  .brand-mark {
    display: block;
    flex-shrink: 0;
  }

  /* Dropdown anchored to the icon — `tandem-floating-pill` supplies the
     surface treatment; this rule only positions and packs the menu. */
  .brand-menu {
    position: absolute;
    top: calc(100% + 6px);
    left: 0;
    min-width: 220px;
    padding: var(--tandem-space-1);
    border-radius: var(--tandem-r-3);
    display: flex;
    flex-direction: column;
    gap: 2px;
    z-index: var(--tandem-z-modal);
  }

  .brand-menu-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--tandem-space-3);
    width: 100%;
    padding: 6px 10px;
    border: none;
    background: transparent;
    color: var(--tandem-fg);
    font: inherit;
    font-size: var(--tandem-text-sm);
    text-align: left;
    cursor: pointer;
    border-radius: var(--tandem-r-2);
  }

  .brand-menu-item:hover,
  .brand-menu-item:focus-visible {
    background: var(--tandem-surface-sunk);
    outline: none;
  }

  .brand-menu-kbd {
    color: var(--tandem-fg-subtle);
    font-family: var(--tandem-font-mono);
    font-size: var(--tandem-text-2xs);
  }

  .brand-menu-divider {
    height: 1px;
    background: var(--tandem-border);
    margin: 4px 6px;
  }

  .brand-menu-heading {
    padding: 6px 10px 2px;
    color: var(--tandem-fg-subtle);
    font-size: var(--tandem-text-2xs);
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }

  /* 2×2 swatch grid for the 4 themes (system/light/dark/warm). Each
     swatch is a square color chip + label. The "system" swatch uses a
     diagonal half-light/half-dark split, the conventional indicator for
     auto/match-system in OS theme pickers. */
  .brand-theme-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 4px;
    padding: 4px 6px 6px;
  }

  .brand-theme-sw {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 6px 8px;
    border: 1px solid transparent;
    border-radius: var(--tandem-r-2);
    background: transparent;
    color: var(--tandem-fg);
    font: inherit;
    font-size: var(--tandem-text-sm);
    text-align: left;
    cursor: pointer;
  }

  .brand-theme-sw:hover,
  .brand-theme-sw:focus-visible {
    background: var(--tandem-surface-sunk);
    outline: none;
  }

  .brand-theme-sw.on {
    border-color: var(--tandem-accent-border);
    background: var(--tandem-accent-bg);
    color: var(--tandem-accent-fg-strong);
  }

  .brand-theme-dot {
    width: 14px;
    height: 14px;
    border-radius: var(--tandem-r-circle);
    border: 1px solid var(--tandem-border-strong);
    flex-shrink: 0;
  }

  .brand-theme-sw[data-theme-swatch="system"] .brand-theme-dot {
    background: linear-gradient(
      135deg,
      var(--tandem-bg) 0%,
      var(--tandem-bg) 50%,
      var(--tandem-fg) 50%,
      var(--tandem-fg) 100%
    );
  }
  .brand-theme-sw[data-theme-swatch="light"] .brand-theme-dot {
    background: var(--tandem-swatch-light);
  }
  .brand-theme-sw[data-theme-swatch="dark"] .brand-theme-dot {
    background: var(--tandem-swatch-dark);
  }
  .brand-theme-sw[data-theme-swatch="warm"] .brand-theme-dot {
    background: var(--tandem-swatch-warm);
  }

  .brand-theme-label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .title-bar-actions {
    display: flex;
    align-items: center;
    gap: var(--tandem-space-2);
    padding: 0 var(--tandem-space-2);
    flex-shrink: 0;
    /* Same z-index lift reason as .title-bar-center — buttons need to sit
       above decorum's overlay drag-region to receive clicks. */
    position: relative;
    z-index: var(--tandem-z-titlebar);
  }

  .title-bar-mode {
    display: inline-flex;
    align-items: center;
    flex: 0 0 auto;
    position: relative;
    z-index: var(--tandem-z-titlebar);
  }
  .title-bar-mode.native-window-row {
    height: 30px;
    margin-top: -14px;
    align-self: flex-start;
  }

  /* #659 default-model chip. Sits in the right action cluster; clicking
     opens Settings → Models. Compact so it doesn't crowd the toolbar; the
     accent-tinted dot signals "active model" without occupying the same
     visual slot as the Claude-active status dot on the brand side. */
  .model-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 22px;
    padding: 0 8px;
    margin: 0 4px;
    background: var(--tandem-surface);
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-pill);
    color: var(--tandem-fg-muted);
    font-size: 11px;
    font-weight: 500;
    cursor: pointer;
    max-width: 160px;
  }
  .model-chip:hover {
    background: var(--tandem-surface-muted);
    color: var(--tandem-fg);
  }
  .model-chip-dot {
    width: 6px;
    height: 6px;
    border-radius: var(--tandem-r-circle);
    background: var(--tandem-accent);
    flex-shrink: 0;
  }
  .model-chip-label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  /* Pinned to the top-right of the brand icon when an updater event has
     fired and not been acknowledged. The contrasting ring keeps WCAG AA
     against --tandem-bg in both themes. */
  .titlebar-settings-dot {
    position: absolute;
    top: 3px;
    right: 3px;
    width: 7px;
    height: 7px;
    border-radius: var(--tandem-r-circle);
    background: var(--tandem-info);
    box-shadow: 0 0 0 2px var(--tandem-surface-muted);
    pointer-events: none;
  }

  @media (forced-colors: active) {
    .titlebar-settings-dot {
      background: Highlight;
      box-shadow: 0 0 0 2px Canvas;
    }
  }

  /* Bare window controls — no pill chrome, flush with the window's
     top-right corner. Negative margins cancel the titlebar's top/right
     padding so the close button sits at (0, 0) relative to the window
     corner; `z-index` lifts the cluster above decorum's overlay drag
     region so the buttons receive clicks. */
  .title-bar-controls {
    display: inline-flex;
    align-items: center;
    height: 30px;
    margin-top: -14px;
    margin-right: -14px;
    margin-left: 6px;
    align-self: flex-start;
    flex-shrink: 0;
    position: relative;
    z-index: var(--tandem-z-titlebar);
  }

  .title-bar-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 36px;
    height: 30px;
    border: none;
    background: transparent;
    color: var(--tandem-fg-muted);
    cursor: pointer;
    padding: 0;
    transition: background 0.1s, color 0.1s;
  }

  /* Window-control hover tint is polish on top of an already-obvious pointer
     target — reduced motion takes the colour change instantly. */
  :global(body.tandem-reduce-motion) .title-bar-btn {
    transition: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .title-bar-btn {
      transition: none;
    }
  }

  .title-bar-btn:hover:not(:disabled) {
    background: color-mix(in srgb, var(--tandem-fg) 6%, transparent);
    color: var(--tandem-fg);
  }

  .title-bar-btn:focus-visible {
    outline: 2px solid var(--tandem-accent);
    outline-offset: -2px;
  }

  .title-bar-btn:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }

  .title-bar-close:hover:not(:disabled) {
    background: var(--tandem-error);
    color: var(--tandem-error-fg);
  }

  @media (forced-colors: active) {
    .title-bar {
      background: ButtonFace;
      border-bottom: 1px solid ButtonText;
      forced-color-adjust: auto;
    }

    .title-bar-btn {
      background: ButtonFace;
      color: ButtonText;
      border: 1px solid ButtonText;
    }

    .title-bar-btn:hover:not(:disabled) {
      background: Highlight;
      color: HighlightText;
    }

    .title-bar-close:hover:not(:disabled) {
      background: Highlight;
      color: HighlightText;
    }
  }
</style>
