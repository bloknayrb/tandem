<script lang="ts">
import type { Snippet } from "svelte";
import type { HTMLButtonAttributes } from "svelte/elements";

/**
 * One button of a `RailTabs` switch. `on` marks the panel showing; `badge`
 * is a count shown only while another tab is on. Other attributes (the
 * `data-testid`, handlers) pass to the button, so each call site keeps its
 * selector as a literal.
 */
let {
  on,
  badge = 0,
  children,
  ...rest
}: { on: boolean; badge?: number; children: Snippet } & HTMLButtonAttributes = $props();
</script>

<button type="button" {...rest} aria-current={on ? "page" : undefined} class={"rail-tab" + (on ? " on" : "")}>
  {@render children()}
  {#if !on && badge > 0}
    <span class="rail-tab-badge">{badge > 9 ? "9+" : badge}</span>
  {/if}
</button>

<style>
  .rail-tab {
    flex: 1;
    text-align: center;
    padding: 5px 8px;
    border: none;
    border-radius: var(--tandem-r-pill);
    background: transparent;
    color: var(--tandem-fg-subtle);
    font: inherit;
    font-weight: 500;
    cursor: pointer;
    position: relative;
    white-space: nowrap;
    transition: background 140ms ease, color 140ms ease;
  }
  .rail-tab:hover:not(.on) {
    color: var(--tandem-fg);
  }
  .rail-tab.on {
    background: var(--tandem-surface);
    color: var(--tandem-fg);
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.05);
  }
  .rail-tab-badge {
    position: absolute;
    top: 2px;
    right: 2px;
    background: var(--tandem-error);
    color: var(--tandem-error-fg);
    font-size: 9px;
    width: 16px;
    height: 16px;
    border-radius: 50%;
    display: flex;
    align-items: center;
    justify-content: center;
    font-weight: 700;
  }
  /* In a narrow rail the label reaches the corner the count sits in. */
  @container rail-tabs (width < 270px) {
    .rail-tab:has(.rail-tab-badge) {
      padding-inline: 4px 20px;
    }
  }
  /* Reduce motion (#1425): a colour-only crossfade. The `@media` guard has the
     same specificity as `.rail-tab`, so it wins only by being declared after
     it; `.rail-tab.on` and `.rail-tab:hover:not(.on)` declare no `transition`
     of their own, so neither races it. If either ever gains one, it joins both
     halves below. */
  @media (prefers-reduced-motion: reduce) {
    .rail-tab {
      transition: none;
    }
  }
  :global(body.tandem-reduce-motion) .rail-tab {
    transition: none;
  }
</style>
