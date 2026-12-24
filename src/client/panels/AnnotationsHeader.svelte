<script lang="ts">
import type { AnnotationSortMode } from "../hooks/useAnnotationOrder.js";

interface Props {
  pendingCount: number;
  sortMode: AnnotationSortMode;
  onToggleSort: () => void;
  /** The active filter and how many annotations it shows. */
  filterLabel: string;
  filterBarOpen: boolean;
  onToggleFilters: () => void;
  onExport?: () => void;
}

let {
  pendingCount,
  sortMode,
  onToggleSort,
  filterLabel,
  filterBarOpen,
  onToggleFilters,
  onExport,
}: Props = $props();
</script>

<div style="padding: var(--tandem-space-3) var(--tandem-space-4); border-bottom: 1px solid var(--tandem-border);">
  <!-- #1382: no "Annotations" title — the rail tab directly above says it,
       and the region is named independently (`role="complementary"
       aria-label="Annotations and chat"` in App.svelte), so deleting the
       heading leaves nothing unnamed.

       The count is NOT redundant with the tab badge and must stay: that badge
       hides on the active tab, and it counts a strict subset (see #1382).
       `aria-hidden` because the live region below already speaks it. No
       heading element either — an <h3> whose only child is an `aria-hidden`
       pill has no accessible text in ANY state, so it would trip axe's
       `empty-heading` (live: see the disabled-rules list in
       tests/e2e/accessibility.spec.ts). -->
  <div style="display: flex; align-items: center;">
    {#if pendingCount > 0}
      <span
        aria-hidden="true"
        style="padding: 1px 6px; font-size: var(--tandem-text-xs); background: var(--tandem-accent); color: var(--tandem-accent-fg); border-radius: var(--tandem-r-pill);"
      >
        {pendingCount}
      </span>
    {/if}
    <span
      aria-live="polite"
      style="position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0,0,0,0);"
    >
      {pendingCount} pending annotation{pendingCount !== 1
        ? "s"
        : ""}
    </span>
    <!-- `margin-left: auto`, not the row's old `justify-content:
         space-between`. The leading item is now conditional, so
         `space-between` can't be trusted to hold these right: with the pill
         absent it parked the lone controls div at flex-start, and they
         snapped to the left edge and back each time the pending count
         crossed 0/1. (The `aria-live` span above is `position: absolute`, so
         it is out of flow and not a flex item at all.) -->
    <div
      style="display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: var(--tandem-space-2); margin-left: auto;"
    >
      <button
        data-testid="annotation-sort-toggle"
        onclick={onToggleSort}
        title={sortMode === "position"
          ? "Sorted by position in document. Click to sort oldest first."
          : "Sorted oldest first. Click to sort by position in document."}
        aria-label={sortMode === "position"
          ? "Annotations sorted by position in document. Switch to oldest first."
          : "Annotations sorted oldest first. Switch to position in document."}
        style="display: flex; align-items: center; gap: 4px; background: none; border: 1px solid var(--tandem-border); border-radius: var(--tandem-r-pill); padding: 3px 10px; font-size: var(--tandem-text-xs); color: var(--tandem-fg-subtle); cursor: pointer; white-space: nowrap;"
      >
        <span style="font-size: 9px; opacity: 0.7;" aria-hidden="true">⇅</span>
        <span>{sortMode === "position" ? "Position" : "Oldest"}</span>
      </button>
      <button
        data-testid="filter-bar-toggle"
        aria-expanded={filterBarOpen}
        onclick={onToggleFilters}
        style="display: flex; align-items: center; gap: 4px; background: none; border: 1px solid var(--tandem-border); border-radius: var(--tandem-r-pill); padding: 3px 10px; font-size: var(--tandem-text-xs); color: var(--tandem-fg-subtle); cursor: pointer; white-space: nowrap;"
      >
        <span>{filterLabel}</span>
        <span style="font-size: 9px; opacity: 0.7;">▾</span>
        <span>Filter</span>
      </button>
      {#if onExport}
        <button
          data-testid="comments-export-open"
          onclick={onExport}
          title="Copy or save this document's comments and notes"
          aria-label="Export comments…"
          style="display: flex; align-items: center; gap: 4px; background: none; border: 1px solid var(--tandem-border); border-radius: var(--tandem-r-pill); padding: 3px 10px; font-size: var(--tandem-text-xs); color: var(--tandem-fg-subtle); cursor: pointer; white-space: nowrap;"
        >
          Export
        </button>
      {/if}
    </div>
  </div>
</div>
