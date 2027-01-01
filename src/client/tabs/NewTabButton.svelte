<script lang="ts">
interface Props {
  /** The new-tab menu is open, and this button with it out of sight. */
  open: boolean;
  /** The menu's card shows, which it does for a moment after it closes too. */
  filled: boolean;
  /** The menu grows to the right, so this stays at the left edge. */
  growRight: boolean;
  onNew: () => void;
  onMenu: () => void;
}

const { open, filled, growRight, onNew, onMenu }: Props = $props();

function pressNew(e: MouseEvent) {
  if (e.shiftKey) onMenu();
  // Not the second click of a double click.
  else if (e.detail <= 1) onNew();
}
</script>

{#snippet glyph(d: string)}
  <svg
    width="10"
    height="10"
    viewBox="0 0 10 10"
    fill="none"
    stroke="currentColor"
    stroke-width="1.4"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path {d} />
  </svg>
{/snippet}

<div
  role="group"
  aria-label="New tab"
  class="tandem-floating-pill tab-add-pill"
  class:open
  class:filled
  class:grow-right={growRight}
>
  <!-- inert: out of sight behind the open menu, Shift+Tab and Enter would still press it. -->
  <button
    type="button"
    class="tab-add-key tab-add-new"
    data-testid="new-tab-scratchpad-btn"
    title="New scratchpad (Shift+click for recent files)"
    aria-label="New scratchpad"
    inert={open}
    onclick={pressNew}
  >
    {@render glyph("M5 0.5V9.5M0.5 5H9.5")}
  </button>
  <button
    type="button"
    class="tab-add-key tab-add-menu"
    data-testid="open-file-btn"
    title="Recent files and more"
    aria-label="Recent files and more"
    aria-haspopup="dialog"
    aria-expanded={open}
    onclick={onMenu}
  >
    {@render glyph("M2 3.5 5 6.5 8 3.5")}
  </button>
</div>

<style>
  /* The closed state of the new-tab morph (DocumentTabs `.nt-morph`), which sets
     `--nt-pill-w`. White/dark/warm background + border + shadow come from
     `.tandem-floating-pill`; absolute so it adds no layout height (the shell height is
     driven by the grid). Fades out fast as the shell opens (phase 1); on close fades back
     in to COMPLETE exactly at the full two-phase collapse-end — delay (p1 + p2 − cascade)
     then a cascade-long fade ends at p1 + p2, so it is opaque the instant the width
     collapse finishes and the filled card drops. No dead window where neither is visible. */
  .tab-add-pill {
    position: absolute;
    top: 0;
    right: 0;
    display: flex;
    pointer-events: auto; /* in the closing shell too, which takes no clicks (DocumentTabs) */
    width: var(--nt-pill-w);
    height: 28px;
    transition:
      border-color 0.15s,
      opacity var(--morph-cascade) var(--tandem-ease-out)
        calc(var(--morph-p2) - var(--morph-cascade));
  }
  .tab-add-pill.grow-right {
    right: auto;
    left: 0;
  }
  /* Reduced motion: this shorthand MIXES a token-driven opacity term with a LITERAL
     0.15s one, so zeroing --morph-cascade/--morph-p2 reaches the fade and nothing else.
     Re-declare the whole shorthand as `none` on the exact selector. Dual guard: the
     in-app `body.tandem-reduce-motion` (class on <body>, so :global(...)) AND the OS
     pref; the media half must come AFTER the rule it guards, since its specificity only
     ties. #1530. */
  :global(body.tandem-reduce-motion) .tab-add-pill {
    transition: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .tab-add-pill {
      transition: none;
    }
  }
  .tab-add-pill.open {
    opacity: 0;
    pointer-events: none;
    transition-delay: 0s; /* fade out fast on open */
  }

  .tab-add-key {
    display: grid;
    place-items: center;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--tandem-fg-subtle);
    cursor: pointer;
  }
  .tab-add-new {
    flex: 1;
    border-radius: 14px 0 0 14px;
  }
  .tab-add-menu {
    flex: 0 0 24px;
    border-left: 1px solid var(--tandem-border);
    border-radius: 0 14px 14px 0;
  }
  .tab-add-key:hover {
    color: var(--tandem-accent);
    background: var(--tandem-surface-sunk);
  }
  /* Accent edges ONLY on the bare pill (:not(.filled)). During the open/close morph the
     shell is `overflow: clip`, which slices an outline or border down to whatever arc
     falls inside the shrinking capsule. They come back whole once the shell has settled. */
  .tab-add-pill:not(.filled):hover {
    border-color: var(--tandem-accent-border);
  }
  /* `:where`, so that Console can draw its own ring. */
  :where(.tab-add-pill:not(.filled)) > .tab-add-key:focus-visible {
    outline: 2px solid var(--tandem-accent);
    outline-offset: 1px;
  }
</style>
