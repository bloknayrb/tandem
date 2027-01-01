<script lang="ts">
import { fingerRows } from "../actions/finger-rows";
import type { ClosedTabRecord } from "../hooks/useClosedTabStack.svelte.js";
import type { RecentFileEntry } from "../utils/recentFiles.js";
import { searchRows, toLauncherRow } from "./newTabLauncher.js";

interface Props {
  recentFiles: RecentFileEntry[];
  /** Reactive head of the closed-tab stack — null hides "Reopen last closed". */
  closedTabTop: ClosedTabRecord | null;
  onOpen: (path: string) => void;
  onBrowse: () => void;
  onNewScratchpad: () => void;
  onReopenClosed: () => void;
  onClose: () => void;
}

let {
  recentFiles,
  closedTabTop,
  onOpen,
  onBrowse,
  onNewScratchpad,
  onReopenClosed,
  onClose,
}: Props = $props();

let query = $state("");
let menuEl: HTMLDivElement | null = $state(null);
let searchInputEl: HTMLInputElement | null = $state(null);

const rows = $derived(recentFiles.map((e) => toLauncherRow(e)));
const filtered = $derived(searchRows(rows, query));
const hasRecents = $derived(rows.length > 0);
const hasQuery = $derived(query.trim().length > 0);

// A7-local icon set (matches the Tandem stroke vocabulary). Inline so the menu
// has no icon-CDN dependency — same convention as the bundle's Glyph.svelte.
const GLYPHS: Record<string, string[]> = {
  plus: ["M12 5v14", "M5 12h14"],
  folder: ["M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z", "M14 3v6h6"],
  undo: ["M3 7v6h6", "M3 13a9 9 0 1 0 3-7"],
  search: ["M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z", "m20 20-3.5-3.5"],
  inbox: ["M3 7l9 6 9-6", "M3 7v10a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V7l-9-4-9 4z"],
};

function getFocusableItems(): HTMLElement[] {
  // The arrow-navigable items (recents + the action buttons) are marked with
  // `data-nav-item`. They are plain <button>s, not role="menuitem" — this is a
  // dialog with a search box + buttons, not an ARIA menu, so menuitem (which
  // requires a menu/menubar parent) would be an aria-required-parent violation.
  return Array.from(menuEl?.querySelectorAll<HTMLElement>("[data-nav-item]") ?? []);
}

function moveFocus(delta: number) {
  const items = getFocusableItems();
  if (items.length === 0) return;
  const cur = items.indexOf(document.activeElement as HTMLElement);
  // Focus is on the search input (or nothing) → enter the list at an edge.
  if (cur === -1) {
    (delta > 0 ? items[0] : items[items.length - 1])?.focus();
    return;
  }
  items[(cur + delta + items.length) % items.length]?.focus();
}

function handleKeyDown(e: KeyboardEvent) {
  if (e.key === "Escape") {
    e.preventDefault();
    onClose();
  } else if (e.key === "ArrowDown") {
    e.preventDefault();
    moveFocus(1);
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    moveFocus(-1);
  }
  // Enter on a focused menuitem is handled natively by the <button>.
}

$effect(() => {
  // A29 (#798): the menu is un-portaled — it lives inside the persistent morph shell
  // in DocumentTabs, which owns positioning (anchored at the + slot) and outside-click
  // dismissal. This component only auto-focuses the search input once mounted. The shell
  // is `overflow:clip` (not a scroll container), so the focus won't trigger an autoscroll;
  // `preventScroll` is belt-and-suspenders for the mid-morph clipped state.
  if (!menuEl) return;
  searchInputEl?.focus({ preventScroll: true });
});
</script>

{#snippet glyph(name: string, size: number, stroke: number)}
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width={stroke}
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    {#each GLYPHS[name] ?? [] as d, i (i)}
      <path {d} />
    {/each}
  </svg>
{/snippet}

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  bind:this={menuEl}
  role="dialog"
  aria-label="New tab"
  onkeydown={handleKeyDown}
  tabindex="-1"
  use:fingerRows
  class="new-tab-menu"
>
  <div class="ntl-search">
    <span class="ntl-search-ic">{@render glyph("search", 13, 1.7)}</span>
    <input
      bind:this={searchInputEl}
      bind:value={query}
      type="text"
      placeholder="Search recent files…"
      aria-label="Search recent files"
      data-testid="new-tab-search"
    />
    {#if hasQuery}
      <button class="ntl-search-clr" type="button" onclick={() => (query = "")} aria-label="Clear search">
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true">
          <path d="M6 6l12 12M6 18L18 6" />
        </svg>
      </button>
    {/if}
    {#if hasRecents}
      <span class="ntl-count" aria-hidden="true">{filtered.length} of {rows.length}</span>
    {/if}
    <span class="ntl-esc" aria-hidden="true">Esc</span>
  </div>

  <div class="ntl-cols">
    <div class="ntl-col ntl-left">
      {#if !hasRecents}
        <div class="ntl-empty" data-testid="new-tab-empty">
          <div class="ntl-empty-ic">{@render glyph("inbox", 16, 1.6)}</div>
          No recent files yet.
          <div class="ntl-sub">Open something and it'll appear here.</div>
        </div>
      {:else if filtered.length === 0}
        <div class="ntl-no-match" data-testid="new-tab-no-match">
          No matches for “{query.trim()}”.
          <div class="ntl-sub">Try a different name, or create a scratchpad.</div>
        </div>
      {:else}
        <div class="ntl-recents">
          {#each filtered as entry, i (entry.row.path)}
            <button
              type="button"
              data-nav-item
              class="ntl-recent"
              data-testid={`new-tab-recent-${i}`}
              onclick={() => onOpen(entry.row.path)}
              title={entry.row.path}
            >
              <span class="ntl-pip ntl-pip-{entry.row.pip}"></span>
              <span class="ntl-body">
                <span class="ntl-name">
                  {#each entry.nameSegments as seg, si (si)}
                    {#if seg.match}<mark>{seg.text}</mark>{:else}{seg.text}{/if}
                  {/each}
                </span>
                {#if entry.row.dir}<span class="ntl-path">{entry.row.dir}</span>{/if}
              </span>
              {#if entry.row.when}<span class="ntl-when">{entry.row.when}</span>{/if}
            </button>
          {/each}
        </div>
      {/if}
    </div>

    <div class="ntl-col ntl-right">
      <div class="ntl-colhead"><span class="ntl-colhead-label">Create</span></div>
      <button
        type="button"
        data-nav-item
        class="ntl-action ntl-action-primary"
        data-testid="palette-item-new-scratchpad"
        onclick={onNewScratchpad}
      >
        <span class="ntl-glyph">{@render glyph("plus", 14, 1.9)}</span>
        <span class="ntl-lbl">New scratchpad</span>
        <span class="ntl-kbd" aria-hidden="true">Ctrl+N</span>
      </button>

      <div class="ntl-colhead"><span class="ntl-colhead-label">Open</span></div>
      <button
        type="button"
        data-nav-item
        class="ntl-action"
        data-testid="new-tab-browse"
        onclick={onBrowse}
      >
        <span class="ntl-glyph">{@render glyph("folder", 13, 1.7)}</span>
        <span class="ntl-lbl">Browse files…</span>
        <span class="ntl-kbd" aria-hidden="true">Ctrl+O</span>
      </button>
      {#if closedTabTop}
        <button
          type="button"
          data-nav-item
          class="ntl-action"
          data-testid="new-tab-reopen-closed"
          onclick={onReopenClosed}
          title={closedTabTop.filePath}
        >
          <span class="ntl-glyph">{@render glyph("undo", 13, 1.7)}</span>
          <span class="ntl-lbl">Reopen last closed</span>
          <span class="ntl-kbd" aria-hidden="true">Ctrl+Alt+T</span>
        </button>
      {/if}
    </div>
  </div>

  <div class="ntl-footer">
    <span class="ntl-kgrp"><span class="ntl-key" aria-hidden="true">↑</span><span class="ntl-key" aria-hidden="true">↓</span>navigate</span>
    <span class="ntl-kgrp"><span class="ntl-key" aria-hidden="true">↵</span>open</span>
    <span class="ntl-spacer"></span>
    <span class="ntl-kgrp">type to filter</span>
  </div>
</div>

<style>
  /* A29 (#798): un-portaled — the menu fills the persistent morph shell in DocumentTabs,
     which paints surface/border/radius/shadow and owns clipping (overflow:clip + a
     clip-margin so focus rings paint). The menu itself must NOT set background/border/
     radius/shadow/z-index or its own overflow clip (which would re-clip focus rings). */
  .new-tab-menu {
    position: static;
    width: 460px;
    display: flex;
    flex-direction: column;
    /* A29 interior cascade (#798): rows rise+fade in during the VERTICAL phase (phase 2),
       top→bottom / L→R ("lead with the nearest part"). Base = --morph-p1 so the cascade
       starts exactly when the height begins growing (after the horizontal unroll). Derived
       from the morph tokens so reduced-motion (which zeroes --morph-p1/p2/cascade) zeroes
       the whole cascade to an instant final state. */
    --nt-cascade-base: var(--morph-p1); /* start when the vertical phase begins */
    --nt-stagger: calc(var(--morph-cascade) * 0.3); /* ≈60ms per canon */
  }

  /* The four reveal rows. The component only mounts on open (DocumentTabs gates the
     body on `bodyMounted`), so this entrance plays once on open and never on close —
     close stays snappy (the rows are clipped away by the collapsing grid, not animated).
     `both` holds each row at opacity:0 through its delay (no flash-then-cascade).
     Do NOT :global()-wrap the keyframes — name + reference are scoped together. */
  @keyframes ntl-rise {
    from {
      opacity: 0;
      transform: translateY(6px);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }
  .ntl-search,
  .ntl-left,
  .ntl-right,
  .ntl-footer {
    animation: ntl-rise var(--morph-cascade) var(--tandem-ease-out) both;
  }
  .ntl-search {
    animation-delay: var(--nt-cascade-base);
  }
  .ntl-left {
    animation-delay: calc(var(--nt-cascade-base) + var(--nt-stagger));
  }
  .ntl-right {
    animation-delay: calc(var(--nt-cascade-base) + 2 * var(--nt-stagger));
  }
  .ntl-footer {
    animation-delay: calc(var(--nt-cascade-base) + 3 * var(--nt-stagger));
  }

  /* Search bar */
  .ntl-search {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 10px 14px;
    border-bottom: 1px solid var(--tandem-border);
    background: var(--tandem-surface);
  }
  .ntl-search-ic {
    color: var(--tandem-fg-faint);
    display: inline-grid;
    place-items: center;
  }
  .ntl-search input {
    flex: 1;
    min-width: 0;
    border: none;
    outline: none;
    background: transparent;
    font-family: var(--tandem-font-sans);
    font-size: 13px;
    color: var(--tandem-fg);
    padding: 0;
  }
  .ntl-search input::placeholder {
    color: var(--tandem-fg-faint);
  }
  .ntl-search-clr {
    width: 16px;
    height: 16px;
    border: none;
    background: transparent;
    color: var(--tandem-fg-faint);
    cursor: pointer;
    border-radius: var(--tandem-r-2);
    display: inline-grid;
    place-items: center;
    opacity: 0.8;
  }
  .ntl-search-clr:hover {
    background: var(--tandem-surface-sunk);
    color: var(--tandem-fg);
  }
  .ntl-count {
    font-family: var(--tandem-font-mono);
    font-size: 10px;
    color: var(--tandem-fg-faint);
    flex-shrink: 0;
  }
  .ntl-esc {
    font-family: var(--tandem-font-mono);
    font-size: 10px;
    color: var(--tandem-fg-faint);
    padding: 1px 6px;
    border-radius: var(--tandem-r-2);
    background: var(--tandem-surface-sunk);
    border: 1px solid var(--tandem-border);
    flex-shrink: 0;
  }

  /* Two columns */
  .ntl-cols {
    display: grid;
    /* As wide as the longest action and its keys, so that no name is cut. A font too wide
       for both leaves the recent files enough to tell them apart. */
    grid-template-columns: minmax(160px, 1fr) minmax(184px, max-content);
    min-height: 0;
  }
  .ntl-col {
    padding: 8px 4px;
    min-width: 0;
  }
  .ntl-right {
    border-left: 1px solid var(--tandem-border);
    background: var(--tandem-surface-muted);
    padding: 8px 6px 6px;
  }
  .ntl-colhead {
    display: flex;
    align-items: center;
    padding: 4px 12px 6px;
  }
  .ntl-colhead-label {
    font-family: var(--tandem-font-mono);
    font-size: 10px;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--tandem-fg-faint);
    flex: 1;
  }

  /* Recents list */
  .ntl-recents {
    max-height: 256px;
    overflow-y: auto;
    -webkit-mask-image: linear-gradient(to bottom, transparent 0, black 8px, black calc(100% - 8px), transparent 100%);
    mask-image: linear-gradient(to bottom, transparent 0, black 8px, black calc(100% - 8px), transparent 100%);
  }
  .ntl-recents::-webkit-scrollbar {
    display: none;
  }
  .ntl-recent {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 7px 12px;
    margin: 0 2px;
    width: calc(100% - 4px);
    border: 1px solid transparent;
    border-radius: var(--tandem-r-3);
    background: transparent;
    cursor: pointer;
    text-align: left;
    font-family: inherit;
    font-size: 12.5px;
    line-height: 1.3;
    color: var(--tandem-fg);
  }
  .ntl-recent:hover {
    background: var(--tandem-surface-sunk);
  }
  .ntl-recent:focus {
    outline: none;
    background: var(--tandem-accent-bg);
    color: var(--tandem-accent-fg-strong);
    border-color: var(--tandem-accent-border);
  }
  .ntl-pip {
    flex: 0 0 6px;
    height: 18px;
    border-radius: 2px;
  }
  .ntl-pip-md {
    background: var(--tandem-author-user);
  }
  .ntl-pip-txt {
    background: var(--tandem-filetype-txt);
  }
  .ntl-pip-html {
    background: var(--tandem-filetype-html);
  }
  .ntl-pip-other {
    background: var(--tandem-fg-faint);
  }
  .ntl-body {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .ntl-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: 500;
  }
  .ntl-name mark {
    background: transparent;
    color: var(--tandem-accent-fg-strong);
    font-weight: 700;
  }
  .ntl-recent:focus .ntl-name mark {
    color: inherit;
    text-decoration: underline;
    text-underline-offset: 2px;
  }
  .ntl-path {
    font-family: var(--tandem-font-mono);
    font-size: 10px;
    color: var(--tandem-fg-faint);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* No `opacity` on these two focus rules. Alpha composites away the token's AA
     margin — measured 4.32:1 (path) and 3.84:1 (timestamp) against a 4.5 floor —
     and a composite is invisible to every contrast instrument in this repo, so
     nothing catches it. Worse, these are `:focus` states, which axe never
     renders. At full opacity they measure 7.74:1. The cost is that on the focused
     row these read the same weight as the label; exactly one row is focused at a
     time, so the de-emphasis is doing no disambiguating work there. See
     App.svelte's `.app-*` note for the same argument. */
  .ntl-recent:focus .ntl-path {
    color: var(--tandem-accent-fg-strong);
  }
  .ntl-when {
    flex: 0 0 auto;
    font-family: var(--tandem-font-mono);
    font-size: 10px;
    color: var(--tandem-fg-faint);
    text-align: right;
    white-space: nowrap;
  }
  .ntl-recent:focus .ntl-when {
    color: var(--tandem-accent-fg-strong);
  }

  /* Empty + no-match states */
  .ntl-empty,
  .ntl-no-match {
    padding: 26px 16px 22px;
    text-align: center;
    font-size: 13px;
    color: var(--tandem-fg-subtle);
    line-height: 1.5;
  }
  .ntl-empty-ic {
    margin: 0 auto 10px;
    width: 32px;
    height: 32px;
    border-radius: var(--tandem-r-3);
    display: grid;
    place-items: center;
    color: var(--tandem-fg-faint);
    background: var(--tandem-surface-sunk);
    border: 1px solid var(--tandem-border);
  }
  .ntl-sub {
    font-size: 11px;
    color: var(--tandem-fg-faint);
    margin-top: 4px;
  }

  /* Action buttons */
  .ntl-action {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 10px;
    width: 100%;
    border: 1px solid transparent;
    border-radius: var(--tandem-r-3);
    background: transparent;
    cursor: pointer;
    text-align: left;
    font-family: inherit;
    font-size: 12.5px;
    color: var(--tandem-fg);
    transition: background 100ms, color 100ms, border-color 100ms;
  }
  /* Reduced motion: these 100ms hover tweens are literal, not token-driven — the
     morph-token zeroing that flattens the row cascade above never reaches them.
     Dual guard: the in-app `body.tandem-reduce-motion` (class on <body>, so
     :global(...)) AND the OS pref, the media half last so it wins the tie. */
  :global(body.tandem-reduce-motion) .ntl-action {
    transition: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .ntl-action {
      transition: none;
    }
  }
  .ntl-action + .ntl-action {
    margin-top: 2px;
  }
  .ntl-action:hover {
    background: var(--tandem-surface);
    border-color: var(--tandem-border);
  }
  .ntl-action:focus:not(.ntl-action-primary) {
    outline: none;
    background: var(--tandem-surface);
    border-color: var(--tandem-accent-border);
    box-shadow: inset 0 0 0 1px var(--tandem-accent-border);
  }
  .ntl-action-primary {
    background: var(--tandem-accent);
    color: var(--tandem-accent-fg);
    border-color: transparent;
    margin: 0 0 4px;
    padding: 9px 10px;
    font-weight: 500;
  }
  .ntl-action-primary:hover {
    background: var(--tandem-accent);
    filter: brightness(1.08);
  }
  .ntl-action-primary:focus {
    outline: none;
    box-shadow: 0 0 0 2px var(--tandem-surface-muted), 0 0 0 4px var(--tandem-accent);
  }
  .ntl-glyph {
    flex: 0 0 18px;
    display: grid;
    place-items: center;
    color: currentColor;
    opacity: 0.65;
  }
  .ntl-action-primary .ntl-glyph {
    opacity: 1;
  }
  .ntl-lbl {
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .ntl-kbd {
    font-family: var(--tandem-font-mono);
    font-size: 10px;
    color: var(--tandem-fg-faint);
    flex-shrink: 0;
  }
  /* `--tandem-accent-fg` on the solid `--tandem-accent` fill is the pairing this
     token exists for; at 0.7 it composited to 3.64:1, under the 4.5 floor. The
     shortcut hint is `aria-hidden`, which exempts it from the accessibility tree
     but not from being text a sighted user reads. Full opacity measures 5.63:1. */
  .ntl-action-primary .ntl-kbd {
    color: var(--tandem-accent-fg);
  }

  /* Footer */
  .ntl-footer {
    padding: 7px 14px;
    border-top: 1px solid var(--tandem-border);
    background: var(--tandem-surface-sunk);
    font-family: var(--tandem-font-mono);
    font-size: 10px;
    color: var(--tandem-fg-faint);
    display: flex;
    align-items: center;
    gap: 16px;
  }
  .ntl-kgrp {
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  .ntl-key {
    padding: 1px 5px;
    border-radius: var(--tandem-r-2);
    background: var(--tandem-surface);
    border: 1px solid var(--tandem-border);
    color: var(--tandem-fg-muted);
    min-width: 14px;
    text-align: center;
  }
  .ntl-spacer {
    flex: 1;
  }
</style>
