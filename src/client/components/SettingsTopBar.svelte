<script lang="ts">
import type { SettingsSectionId } from "../settings/destinations";
import type { SettingsSearchFacts } from "../settings/search";
import SettingsSearch from "./settings-tabs/SettingsSearch.svelte";

/**
 * The bar across the top of Settings. It comes before both columns, so the
 * drawer opens under it and never covers it.
 */
interface Props {
  headingId: string;
  /** The button that opens the list of pages in a narrow window. */
  drawerButton?: HTMLButtonElement;
  drawerOpen: boolean;
  onToggleDrawer: () => void;
  /** Something was typed in the search field. */
  onSearch: () => void;
  onPick: (section: SettingsSectionId) => void;
  facts: SettingsSearchFacts;
  canReach: (section: SettingsSectionId) => boolean;
  onClose: () => void;
}

let {
  headingId,
  drawerButton = $bindable(),
  drawerOpen,
  onToggleDrawer,
  onSearch,
  onPick,
  facts,
  canReach,
  onClose,
}: Props = $props();

let search: SettingsSearch | undefined = $state();

export function clearSearch(): void {
  search?.clear();
}
</script>

<!-- Not a <header>: inside a dialog that is a second banner landmark. -->
<div class="settings-modal-bar">
  <button
    bind:this={drawerButton}
    type="button"
    class="settings-modal-narrow-hamburger"
    data-testid="settings-modal-narrow-hamburger"
    aria-label="Settings pages"
    aria-expanded={drawerOpen}
    onclick={onToggleDrawer}
  >
    <svg
      aria-hidden="true"
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      stroke-linecap="round"
    >
      <line x1="4" y1="7" x2="20" y2="7" />
      <line x1="4" y1="12" x2="20" y2="12" />
      <line x1="4" y1="17" x2="20" y2="17" />
    </svg>
  </button>
  <div id={headingId} class="settings-modal-sidebar-title">Settings</div>
  <SettingsSearch bind:this={search} {facts} {canReach} {onPick} onType={onSearch} />
  <button
    type="button"
    onclick={onClose}
    data-testid="settings-modal-close-btn"
    class="settings-modal-close"
    aria-label="Close settings"
  >
    ×
  </button>
</div>

<style>
  /* Wraps, so the results, and in a narrow window the field, take rows of their
     own under the title while staying before Close in the tab order. */
  .settings-modal-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0 var(--tandem-space-3);
    flex-shrink: 0;
    padding: 0 var(--tandem-space-4) 0 var(--tandem-space-5);
    border-bottom: 1px solid var(--tandem-border);
  }

  .settings-modal-sidebar-title {
    margin-right: auto;
    display: flex;
    align-items: center;
    min-height: 48px;
    font-size: 16px;
    font-weight: 700;
    color: var(--tandem-fg);
  }

  .settings-modal-close {
    background: none;
    border: 1px solid transparent;
    cursor: pointer;
    color: var(--tandem-fg-subtle);
    font-size: 18px;
    line-height: 1;
    width: 28px;
    height: 28px;
    display: grid;
    place-items: center;
    padding: 0;
    border-radius: var(--tandem-r-2);
  }

  .settings-modal-close:hover {
    color: var(--tandem-fg);
    background: var(--tandem-surface-sunk);
  }

  .settings-modal-close:focus-visible {
    color: var(--tandem-fg);
    outline: 2px solid var(--tandem-accent);
    outline-offset: 1px;
  }

  /* Hidden while the list of pages is a column. */
  .settings-modal-narrow-hamburger {
    display: none;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    padding: 0;
    background: none;
    border: none;
    color: var(--tandem-fg-muted);
    cursor: pointer;
    border-radius: var(--tandem-r-3);
  }

  .settings-modal-narrow-hamburger:hover {
    background: var(--tandem-surface-muted);
    color: var(--tandem-fg);
  }

  .settings-modal-narrow-hamburger:focus-visible {
    outline: 2px solid var(--tandem-accent);
    outline-offset: 1px;
  }

  @media (max-width: 860px) {
    .settings-modal-narrow-hamburger {
      display: inline-flex;
    }
  }
</style>
