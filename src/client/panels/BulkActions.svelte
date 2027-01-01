<script lang="ts">
import { tick } from "svelte";
import { barIn, barOut } from "./cardMotion";
import type { ReviewSelection } from "./review-selection.svelte";

interface Props {
  bulkConfirm: "accept" | "dismiss" | null;
  pendingCount: number;
  allPendingCount: number;
  onConfirmAccept: () => void;
  onConfirmDismiss: () => void;
  onCancel: () => void;
  onRequestAccept: () => void;
  onRequestDismiss: () => void;
  /** Select mode (#989); while it is on, the row acts on the picked cards. */
  selection: ReviewSelection;
  /** Bind to get a reference to the confirm button for programmatic focus. */
  confirmRef?: HTMLButtonElement | null;
  /** App reduce-motion setting; threaded from SidePanel (A25, #798). */
  reduceMotion?: boolean;
}

let {
  bulkConfirm,
  pendingCount,
  allPendingCount,
  onConfirmAccept,
  onConfirmDismiss,
  onCancel,
  onRequestAccept,
  onRequestDismiss,
  selection,
  confirmRef = $bindable(null),
  reduceMotion = false,
}: Props = $props();

const isAccept = $derived(bulkConfirm === "accept");
const selectedCount = $derived(selection.selected.length);
const countLabel = $derived.by(() => {
  if (selection.active) return `${selectedCount} selected?`;
  return pendingCount === allPendingCount
    ? `${pendingCount} annotations?`
    : `${pendingCount} of ${allPendingCount} pending?`;
});

let selectBtnEl: HTMLButtonElement | null = $state(null);
let selectAllEl: HTMLInputElement | null = $state(null);

// Each swaps the row out from under the button just pressed, so the keyboard
// focus is handed to the row that replaces it.
async function startSelecting() {
  selection.start();
  await tick();
  selectAllEl?.focus();
}
async function stopSelecting() {
  selection.stop();
  await tick();
  selectBtnEl?.focus();
}

const smallBtnBase =
  "padding: 2px 8px; font-size: var(--tandem-text-xs); border: 1px solid var(--tandem-border-strong); border-radius: var(--tandem-r-1); cursor: pointer;";
const offWhenEmpty = $derived(selectedCount === 0 ? "opacity: 0.5; cursor: default;" : "");
</script>

{#if pendingCount > 1 || selection.active}
  <div
    class="bulk-row"
    in:barIn={{ reduceMotion }}
    out:barOut={{ reduceMotion, exitMs: 180 }}
    style="padding: 6px var(--tandem-space-4); border-bottom: 1px solid var(--tandem-border); display: flex; flex-wrap: wrap; gap: 4px; align-items: center;"
  >
    {#if bulkConfirm}
      <span style="font-size: var(--tandem-text-xs); color: var(--tandem-fg);">
        {isAccept ? "Accept" : "Dismiss"}
        {countLabel}
      </span>
      <button
        bind:this={confirmRef}
        data-testid="bulk-confirm-btn"
        data-accepts={isAccept || undefined}
        onclick={isAccept ? onConfirmAccept : onConfirmDismiss}
        style="{smallBtnBase} background: {isAccept
          ? 'var(--tandem-success-bg)'
          : 'var(--tandem-error-bg)'}; color: {isAccept
          ? 'var(--tandem-success-fg-strong)'
          : 'var(--tandem-error-fg-strong)'}; font-weight: 600;"
      >
        Confirm
      </button>
      <button
        data-testid="bulk-cancel-btn"
        onclick={onCancel}
        style="{smallBtnBase} background: var(--tandem-surface); color: var(--tandem-fg-muted);"
      >
        Cancel
      </button>
    {:else if selection.active}
      <label
        style="display: flex; align-items: center; gap: var(--tandem-space-1); margin-right: auto; font-size: var(--tandem-text-xs); color: var(--tandem-fg); cursor: pointer;"
      >
        <input
          bind:this={selectAllEl}
          type="checkbox"
          data-testid="bulk-select-all"
          aria-label="Select all"
          checked={selectedCount === selection.selectableCount}
          indeterminate={selectedCount > 0 && selectedCount < selection.selectableCount}
          onchange={selection.toggleAll}
          style="cursor: pointer;"
        />
        <span data-testid="bulk-selected-count">
          {selectedCount} of {selection.selectableCount} selected
        </span>
      </label>
      <button
        data-testid="bulk-accept-selected-btn"
        onclick={onRequestAccept}
        disabled={selectedCount === 0}
        style="{smallBtnBase} {offWhenEmpty} background: var(--tandem-success-bg); color: var(--tandem-success-fg-strong);"
      >
        Accept
      </button>
      <button
        data-testid="bulk-dismiss-selected-btn"
        onclick={onRequestDismiss}
        disabled={selectedCount === 0}
        style="{smallBtnBase} {offWhenEmpty} background: var(--tandem-error-bg); color: var(--tandem-error-fg-strong);"
      >
        Dismiss
      </button>
      <button
        data-testid="bulk-select-done-btn"
        onclick={stopSelecting}
        style="{smallBtnBase} background: var(--tandem-surface); color: var(--tandem-fg-muted);"
      >
        Done
      </button>
    {:else}
      <button
        data-testid="bulk-accept-btn"
        onclick={onRequestAccept}
        style="{smallBtnBase} background: var(--tandem-success-bg); color: var(--tandem-success-fg-strong);"
      >
        Accept All ({pendingCount})
      </button>
      <button
        data-testid="bulk-dismiss-btn"
        onclick={onRequestDismiss}
        style="{smallBtnBase} background: var(--tandem-error-bg); color: var(--tandem-error-fg-strong);"
      >
        Dismiss All
      </button>
      {#if selection.selectableCount > 1}
        <button
          bind:this={selectBtnEl}
          data-testid="bulk-select-btn"
          onclick={startSelecting}
          style="{smallBtnBase} background: var(--tandem-surface); color: var(--tandem-fg-muted);"
        >
          Select…
        </button>
      {/if}
    {/if}
  </div>
{/if}
