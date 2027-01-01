<script lang="ts">
import "../editor/toolbar/toolbar-chrome.css";
import { untrack } from "svelte";
import { clickOutside } from "../actions/clickOutside.svelte";
import { fingerRows } from "../actions/finger-rows";
import {
  type DisplayPrefsUpdate,
  EDITOR_MEASURE_LABEL,
  EDITOR_MEASURES,
  type EditorMeasure,
} from "../hooks/useTandemSettings";
import {
  namedTextSize,
  TEXT_SIZE_LABEL,
  TEXT_SIZES,
  type TextSizeChange,
  textSizeLabel,
  textSizeStep,
} from "../settings/text-size";
import { ESCAPE_OWNER_ATTR } from "../utils/escape-owner";
import { focusMenuEntryPoint, handleMenuArrowKeys } from "../utils/menuKeys";
import { changeWebViewZoom, webViewZoom } from "../zoom/webview-zoom.svelte";
import { type ZoomChange, zoomLabel } from "../zoom/zoom-steps";

/**
 * Display menu (#1705 text size, #1706 reading measure): a quick, point-of-use
 * home for the editor's reading presets, which otherwise live only in the
 * Settings modal, and for the desktop window's zoom (#2862).
 *
 * It keeps NO copy of either preset. Both props are read straight from the
 * settings store by the parent and every pick goes back through `onUpdate`,
 * which App wires to `settingsState.updateSettings` — the same write path the
 * Settings radiogroups use. So the modal and this menu cannot disagree: there
 * is one state, rendered in two places.
 *
 * Mechanics copied from DecorationsMenu on purpose (clickOutside on one
 * wrapper, ESCAPE_OWNER_ATTR while open, focus the entry point on open, APG
 * arrow keys, a single guarded close path) so the two menus in the bar behave
 * identically from the keyboard.
 */
interface Props {
  textPx: number;
  editorMeasure: EditorMeasure;
  onUpdate: (partial: DisplayPrefsUpdate) => void;
}

let { textPx, editorMeasure, onUpdate }: Props = $props();

const triggerLabel = $derived(
  `Display options: text ${textSizeLabel(textPx)}, line width ${EDITOR_MEASURE_LABEL[editorMeasure]}`,
);

const zoom = $derived(webViewZoom());
// Kept enabled at 100% and at either end, where they do nothing: disabling the
// item that was just pressed would drop the focus out of the menu.
const ZOOM_ITEMS: ReadonlyArray<{ change: ZoomChange; label: string }> = [
  { change: "in", label: "Zoom in" },
  { change: "out", label: "Zoom out" },
  { change: "reset", label: "Reset zoom to 100%" },
];

const TEXT_ITEMS: ReadonlyArray<{ change: TextSizeChange; label: string }> = [
  { change: "larger", label: "Larger" },
  { change: "smaller", label: "Smaller" },
];

function stepText(change: TextSizeChange) {
  const next = textSizeStep(textPx, change);
  if (next) onUpdate(next);
}

let menuOpen = $state(false);
let triggerBtn = $state<HTMLButtonElement | null>(null);
let menuEl = $state<HTMLDivElement | null>(null);

// The trigger is a sibling of the menu, so focus must be moved in explicitly
// or the first arrow press never reaches the menu's handler.
$effect(() => {
  if (!menuOpen) return;
  // No checked text size to start on: the steps are where this one came from.
  const custom = untrack(() => namedTextSize(textPx)) === null;
  if (custom) menuEl?.querySelector<HTMLElement>(".dm-text-step")?.focus();
  else focusMenuEntryPoint(menuEl);
});

// Same guarded restore as DecorationsMenu: clickOutside fires on mousedown,
// before the browser moves focus, so only pull focus back to the trigger when
// it is still inside the menu (or already lost to <body>).
function closeMenu() {
  const ours =
    (!!menuEl && menuEl.contains(document.activeElement)) ||
    document.activeElement === document.body ||
    document.activeElement === null;
  menuOpen = false;
  if (ours) triggerBtn?.focus();
}

function handleKey(e: KeyboardEvent) {
  if (handleMenuArrowKeys(e)) return;
  if (e.key === "Escape" && menuOpen) {
    e.stopPropagation();
    closeMenu();
  }
}

// A measure pick writes ONLY `editorMeasure` — never rail visibility or
// width — and `mergeAndClampSettings`' `isOneOf(EDITOR_MEASURES, …)` clamp
// is its write guard.
function pick(partial: DisplayPrefsUpdate) {
  onUpdate(partial);
  closeMenu();
}
</script>

{#snippet check()}
  <svg class="dm-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5" /></svg>
{/snippet}

<!-- One clickOutside node around trigger AND menu (node.contains), exactly as
     DecorationsMenu does — a separate wrapper would read a trigger click as
     "outside" and re-close instantly. -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="dm-wrap"
  data-tauri-drag-region="false"
  {...(menuOpen ? { [ESCAPE_OWNER_ATTR]: "" } : {})}
  use:clickOutside={closeMenu}
  onkeydown={handleKey}
>
  <button
    bind:this={triggerBtn}
    type="button"
    class="dm-trigger tandem-toolbar-ctl"
    data-console-word="DISPLAY"
    data-testid="display-menu-trigger"
    aria-haspopup="menu"
    aria-expanded={menuOpen}
    aria-label={triggerLabel}
    title={triggerLabel}
    onclick={() => (menuOpen = !menuOpen)}
  >
    <span class="dm-glyph" aria-hidden="true">Aa</span>
  </button>

  {#if menuOpen}
    <div use:fingerRows class="dm-menu" data-testid="display-menu">
      <div bind:this={menuEl} role="menu" aria-label="Display">
        {#if zoom !== null}
          <div role="group" aria-label={`Zoom, now ${zoomLabel(zoom)}`}>
            <div class="dm-head" aria-hidden="true">
              Zoom <span data-testid="display-menu-zoom-level">{zoomLabel(zoom)}</span>
            </div>
            {#each ZOOM_ITEMS as { change, label } (change)}
              <!-- No closeMenu: zooming usually takes more than one step. -->
              <button
                type="button"
                class="dm-item"
                role="menuitem"
                data-testid={`display-menu-zoom-${change}`}
                onclick={() => changeWebViewZoom(change)}
              >
                <span class="dm-label">{label}</span>
              </button>
            {/each}
          </div>
          <div class="dm-div" role="separator"></div>
        {/if}
        <div role="group" aria-label={`Text size, now ${textPx} px`}>
          <div class="dm-head" aria-hidden="true">
            Text size <span data-testid="display-menu-text-px">{textPx} px</span>
          </div>
          {#each TEXT_ITEMS as { change, label } (change)}
            <!-- No closeMenu, as for zoom. -->
            <button
              type="button"
              class="dm-item dm-text-step"
              role="menuitem"
              data-testid={`display-menu-text-${change}`}
              onclick={() => stepText(change)}
            >
              <span class="dm-label">{label}</span>
            </button>
          {/each}
          {#each TEXT_SIZES as size (size)}
            <button
              type="button"
              class="dm-item"
              role="menuitemradio"
              aria-checked={namedTextSize(textPx) === size}
              data-testid={`display-menu-text-size-${size}`}
              onclick={() => pick({ textSize: size })}
            >
              <span class="dm-label">{TEXT_SIZE_LABEL[size]}</span>
              {@render check()}
            </button>
          {/each}
        </div>
        <div class="dm-div" role="separator"></div>
        <!-- Iterated from EDITOR_MEASURES, the union's source of truth, so a
             new preset cannot be settable in Settings and missing here. -->
        <div role="group" aria-label="Line width">
          <div class="dm-head" aria-hidden="true">Line width</div>
          {#each EDITOR_MEASURES as measure (measure)}
            <button
              type="button"
              class="dm-item"
              role="menuitemradio"
              aria-checked={editorMeasure === measure}
              data-testid={`display-menu-measure-${measure}`}
              onclick={() => pick({ editorMeasure: measure })}
            >
              <span class="dm-label">{EDITOR_MEASURE_LABEL[measure]}</span>
              {@render check()}
            </button>
          {/each}
        </div>
      </div>
    </div>
  {/if}
</div>

<style>
  .dm-wrap {
    position: relative;
    display: inline-flex;
    align-items: center;
  }

  /* Resting metrics come from .tandem-toolbar-ctl (toolbar-chrome.css); the
     hover / focus / open states are this control's own, per the cascade
     contract. The open state is a neutral press, never an accent: in this bar
     the accent marks formatting applied to the selection. */
  .dm-trigger {
    flex-shrink: 0;
    transition: background 120ms, color 120ms, box-shadow 120ms;
  }
  :global(body.tandem-reduce-motion) .dm-trigger {
    transition: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .dm-trigger {
      transition: none;
    }
  }
  .dm-trigger:hover {
    background: var(--tandem-surface-muted);
    color: var(--tandem-fg);
  }
  .dm-trigger:focus-visible {
    outline: 2px solid var(--tandem-accent);
    outline-offset: 1px;
  }
  .dm-trigger[aria-expanded="true"],
  .dm-trigger[aria-expanded="true"]:hover {
    background: var(--tandem-surface-sunk);
    color: var(--tandem-fg);
    box-shadow: var(--tandem-shadow-inset);
  }
  .dm-glyph {
    font-size: var(--tandem-text-sm);
    font-weight: 600;
    letter-spacing: -0.02em;
  }

  .dm-menu {
    position: absolute;
    top: calc(100% + 8px);
    right: 0;
    min-width: 200px;
    /* At 200% zoom a small window is shorter than the menu, Reset included. */
    max-height: calc(100vh - 120px);
    overflow-y: auto;
    background: var(--tandem-surface);
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-3);
    box-shadow: var(--tandem-shadow-2);
    padding: var(--tandem-space-1);
    z-index: var(--tandem-z-dropdown);
  }
  .dm-head {
    padding: 7px 10px 3px;
    color: var(--tandem-fg-subtle);
    font-size: var(--tandem-text-2xs);
    text-transform: uppercase;
    letter-spacing: 0.05em;
    font-family: var(--tandem-font-mono);
  }
  .dm-item {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    padding: 7px 10px;
    border: none;
    background: transparent;
    color: var(--tandem-fg);
    font: inherit;
    font-size: 13px;
    text-align: left;
    cursor: pointer;
    border-radius: var(--tandem-r-2);
    box-sizing: border-box;
  }
  .dm-item:hover,
  .dm-item:focus-visible {
    background: var(--tandem-surface-sunk);
    outline: none;
  }
  .dm-label {
    flex: 1;
  }
  /* Checked state is a glyph, not a fill, so the current preset reads the same
     in forced-colors mode and never competes with the accent. */
  .dm-check {
    width: 14px;
    height: 14px;
    flex-shrink: 0;
    color: var(--tandem-fg-muted);
    visibility: hidden;
  }
  .dm-item[aria-checked="true"] .dm-check {
    visibility: visible;
  }
  .dm-div {
    height: 1px;
    background: var(--tandem-border);
    margin: 4px 6px;
  }
</style>
