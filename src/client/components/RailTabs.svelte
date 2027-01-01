<script lang="ts">
import type { Snippet } from "svelte";

/**
 * The pill switch at the top of a side rail: the right rail's Annotations and
 * Chat, and a `.pmd`'s Outline and Pages on the left (pmd-render pages-tab
 * plan, item 1). Holds `RailTab` buttons.
 */
let { label, children }: { label?: string; children: Snippet } = $props();
</script>

<div class="rail-tabs-row">
  <!-- `aria-current` rather than role="tab"/aria-selected: this mirrors
       the Settings sidebar switcher (SettingsModal.svelte), which is the
       same shape — plain buttons that swap which always-mounted panel is
       displayed. role="tab" would oblige the APG pattern's roving
       tabindex, taking one of these buttons out of the tab order;
       that is a keyboard behaviour change, not an additive fix. See #1452. -->
  <div class="rail-tabs-track" role={label ? "group" : undefined} aria-label={label}>
    {@render children()}
  </div>
</div>

<style>
  .rail-tabs-row {
    container: rail-tabs / inline-size;
    display: flex;
    align-items: center;
    gap: var(--tandem-space-2);
    margin: 12px 12px 10px;
    flex-shrink: 0;
  }
  .rail-tabs-track {
    display: flex;
    flex: 1;
    gap: 3px;
    padding: 4px;
    background: var(--tandem-surface-sunk);
    border-radius: var(--tandem-r-pill);
    font-size: 11.5px;
  }
</style>
