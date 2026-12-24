<script lang="ts" module>
export type SyncState = "connected" | "reconnecting" | "disconnected";

/** Document sync only: a connected AI is a different fact. */
export const SYNC_TEXT: Record<SyncState, string> = {
  connected: "Sync connected",
  reconnecting: "Sync reconnecting…",
  disconnected: "Sync offline",
};

export function syncStateOf(connected: boolean, reconnectAttempts: number): SyncState {
  if (connected) return "connected";
  return reconnectAttempts > 0 ? "reconnecting" : "disconnected";
}
</script>

<script lang="ts">
import { scrollFade } from "../actions/scrollFade.svelte";
import type { SettingsTab } from "../settings/ids";

/** The list of Settings pages: a column, or a drawer in a narrow window. */
interface Props {
  pages: readonly SettingsTab[];
  currentId: string;
  onPick: (id: string) => void;
  /** Whether it is a drawer at this width. A closed one is inert. */
  drawer: boolean;
  drawerOpen: boolean;
  syncState: SyncState;
  version?: string;
}

let {
  pages,
  currentId,
  onPick,
  drawer,
  drawerOpen = $bindable(),
  syncState,
  version,
}: Props = $props();

const uid = $props.id();
let navEl: HTMLElement | undefined = $state();
let asideEl: HTMLElement | undefined = $state();

/** The page beside an open drawer is inert, so a press on it lands on their shared parent. */
function closeOnPressBeside(e: PointerEvent): void {
  if (drawer && drawerOpen && e.target === asideEl?.parentElement) drawerOpen = false;
}

/** The pages in order, split where the group heading changes. */
const navGroups = $derived.by(() => {
  const groups: { label: string | undefined; tabs: SettingsTab[] }[] = [];
  for (const tab of pages) {
    const last = groups.at(-1);
    if (last && last.label === tab.group) last.tabs.push(tab);
    else groups.push({ label: tab.group, tabs: [tab] });
  }
  return groups;
});

export function currentButton(): HTMLElement | null {
  return navEl?.querySelector<HTMLElement>('.settings-modal-nav-btn[aria-current="page"]') ?? null;
}

export function focusCurrent(): void {
  const current = currentButton();
  if (!current || !navEl) return;
  // Scrolled by hand: `scrollIntoView` would also scroll the dialog sideways to
  // meet a drawer that is still sliding in.
  navEl.scrollTop = current.offsetTop - (navEl.clientHeight - current.offsetHeight) / 2;
  current.focus({ preventScroll: true });
}
</script>

<svelte:window onpointerdown={closeOnPressBeside} />

<aside
  bind:this={asideEl}
  class="settings-modal-sidebar"
  data-drawer-open={drawerOpen}
  inert={drawer && !drawerOpen}
>
  <nav
    bind:this={navEl}
    aria-label="Settings pages"
    class="settings-modal-sidebar-nav tandem-scroll-fade-y"
    use:scrollFade={"y"}
  >
    {#each navGroups as group, i (i)}
      {#if group.label}
        <div
          role="group"
          aria-labelledby={`${uid}-group-${i}`}
          class="settings-modal-nav-group"
        >
          <div id={`${uid}-group-${i}`} class="settings-modal-nav-group-label">
            {group.label}
          </div>
          {@render navButtons(group.tabs)}
        </div>
      {:else}
        {@render navButtons(group.tabs)}
      {/if}
    {/each}
  </nav>

  <div class="settings-modal-sidebar-foot" data-testid="settings-modal-sidebar-footer">
    <!-- Hidden: the dialog's own announcer says the same words. -->
    <div
      class="settings-modal-sidebar-status"
      data-testid="settings-modal-mcp-status"
      aria-hidden="true"
    >
      <span class="settings-modal-status-dot" data-state={syncState}></span>
      <span>{SYNC_TEXT[syncState]}</span>
    </div>
    {#if version}
      <span class="settings-modal-version-chip" data-testid="settings-modal-sidebar-version">
        v{version}
      </span>
    {/if}
  </div>
</aside>

{#snippet navButtons(pages: SettingsTab[])}
  {#each pages as tab (tab.id)}
    <button
      type="button"
      aria-current={currentId === tab.id ? "page" : undefined}
      data-active={currentId === tab.id ? "true" : "false"}
      data-testid={`settings-modal-tab-${tab.id}`}
      onclick={() => onPick(tab.id)}
      class="settings-modal-nav-btn"
    >
      <svg
        aria-hidden="true"
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
        style="flex-shrink: 0;"
      >
        <path d={tab.icon} />
      </svg>
      <span>{tab.label}</span>
    </button>
  {/each}
{/snippet}

<style>
  .settings-modal-sidebar {
    display: flex;
    flex-direction: column;
    min-height: 0;
    border-right: 1px solid var(--tandem-border);
    background: var(--tandem-surface-muted);
  }

  .settings-modal-version-chip {
    font-family: var(--tandem-font-mono);
    font-size: 10px;
    font-weight: 500;
    color: var(--tandem-fg-subtle);
    padding: 1px 6px;
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-pill);
    background: var(--tandem-surface);
    line-height: 1.5;
  }

  .settings-modal-sidebar-nav {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 2px;
    flex: 1;
    min-height: 0;
    padding: var(--tandem-space-3);
    overflow-y: auto;
  }

  .settings-modal-nav-group {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .settings-modal-nav-group + .settings-modal-nav-group {
    margin-top: var(--tandem-space-4);
  }

  .settings-modal-nav-group-label {
    padding: 0 var(--tandem-space-3) var(--tandem-space-1);
    font-size: 11px;
    font-weight: 600;
    color: var(--tandem-fg-subtle);
  }

  .settings-modal-nav-btn {
    width: 100%;
    display: flex;
    align-items: center;
    gap: var(--tandem-space-2);
    min-height: 32px;
    flex-shrink: 0;
    padding: var(--tandem-space-1) var(--tandem-space-3);
    border: 1px solid transparent;
    border-radius: var(--tandem-r-3);
    background: transparent;
    color: var(--tandem-fg-muted);
    font-size: 13px;
    font-weight: 500;
    text-align: left;
    cursor: pointer;
    transition: background 100ms, color 100ms;
  }

  /* Sidebar nav rows: the active tab is conveyed by the final background and
     weight, so reduced motion can drop the crossfade entirely. */
  :global(body.tandem-reduce-motion) .settings-modal-nav-btn {
    transition: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .settings-modal-nav-btn {
      transition: none;
    }
  }

  .settings-modal-nav-btn:hover {
    background: var(--tandem-surface);
    color: var(--tandem-fg);
  }

  .settings-modal-nav-btn:focus-visible {
    outline: 2px solid var(--tandem-accent);
    outline-offset: 1px;
  }

  .settings-modal-nav-btn[data-active="true"] {
    background: var(--tandem-accent-bg);
    color: var(--tandem-accent-fg-strong);
    font-weight: 600;
  }

  /* The accent tint is gone in this mode, and its text color goes with it. */
  @media (forced-colors: active) {
    .settings-modal-nav-btn[data-active="true"] {
      forced-color-adjust: none;
      background: Highlight;
      color: HighlightText;
    }
  }

  .settings-modal-sidebar-foot {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--tandem-space-1) var(--tandem-space-2);
    flex-shrink: 0;
    padding: var(--tandem-space-2) var(--tandem-space-4);
    border-top: 1px solid var(--tandem-border);
  }

  .settings-modal-sidebar-status {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    color: var(--tandem-fg-muted);
  }

  .settings-modal-status-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--tandem-fg-subtle);
    flex-shrink: 0;
  }

  .settings-modal-status-dot[data-state="connected"] {
    background: var(--tandem-success);
  }

  .settings-modal-status-dot[data-state="reconnecting"] {
    background: var(--tandem-warning);
  }

  .settings-modal-status-dot[data-state="disconnected"] {
    background: var(--tandem-error);
  }

  @media (max-width: 860px) {
    .settings-modal-sidebar {
      position: absolute;
      top: 0;
      bottom: 0;
      left: 0;
      width: min(260px, 80vw);
      transform: translateX(-100%);
      transition: transform 0.18s ease;
      z-index: 2;
    }

    /* W9 drawer slide. Both halves stay *inside* the width query — the
       transition only exists below 860px, and a guard hoisted out of it would
       also kill motion on layouts that never collapse the sidebar. The drawer
       still opens and closes; under reduced motion it appears in place. */
    :global(body.tandem-reduce-motion) .settings-modal-sidebar {
      transition: none;
    }
    @media (prefers-reduced-motion: reduce) {
      .settings-modal-sidebar {
        transition: none;
      }
    }

    /* The shadow belongs to the open drawer only: closed, it would still fall
       across the left edge of the page from just outside the window. */
    .settings-modal-sidebar[data-drawer-open="true"] {
      transform: translateX(0);
      box-shadow: var(--tandem-shadow-3);
    }
  }

  @media (max-width: 640px) {
    .settings-modal-sidebar {
      width: 100%;
    }

    .settings-modal-sidebar[data-drawer-open="true"] {
      box-shadow: none;
    }
  }
</style>
