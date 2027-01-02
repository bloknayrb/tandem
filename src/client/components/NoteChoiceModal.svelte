<script lang="ts">
import { onMount } from "svelte";
import { type FoundNotes, type NoteMatch, noteName } from "../../shared/wikilink";
import { trapTab } from "../utils/focus-trap.js";

/**
 * Which note a `[[link]]` means, when its name fits several, or when the search
 * stopped early and so may have missed the one that was meant. Mounted only
 * while open.
 */
interface Props {
  target: string;
  found: FoundNotes;
  onChoose: (note: NoteMatch) => void;
  onClose: () => void;
}

let { target, found, onChoose, onClose }: Props = $props();

let dialogEl: HTMLElement | null = $state(null);

const name = $derived(noteName(target));

onMount(() => {
  const before = document.activeElement;
  dialogEl?.querySelector<HTMLElement>("li button")?.focus();
  // Capture phase + stopPropagation, as VersionHistoryModal, so the app's
  // global Escape handler never sees it.
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    onClose();
  };
  window.addEventListener("keydown", onKey, { capture: true });
  return () => {
    window.removeEventListener("keydown", onKey, { capture: true });
    if (before instanceof HTMLElement && document.contains(before)) before.focus();
  };
});

/** The arrow keys go through the list; Tab works too. */
function onListKey(e: KeyboardEvent) {
  const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
  if (!step || !dialogEl) return;
  e.preventDefault();
  const buttons = [...dialogEl.querySelectorAll<HTMLElement>("li button")];
  const at = buttons.indexOf(document.activeElement as HTMLElement);
  buttons[Math.min(Math.max(at + step, 0), buttons.length - 1)]?.focus();
}
</script>

<div
  role="presentation"
  class="modal-backdrop"
  onclick={(e) => {
    if (e.target === e.currentTarget) onClose();
  }}
>
  <div
    role="dialog"
    aria-modal="true"
    aria-labelledby="note-choice-title"
    aria-describedby="note-choice-why"
    tabindex="-1"
    bind:this={dialogEl}
    class="note-choice console-window"
    data-testid="note-choice-modal"
    onkeydown={(e) => {
      e.stopPropagation();
      trapTab(e, dialogEl);
      onListKey(e);
    }}
  >
    <header class="modal-header">
      <h2 id="note-choice-title">Which “{name}”?</h2>
      <button
        type="button"
        class="modal-close"
        data-testid="note-choice-close"
        onclick={onClose}
        aria-label="Close without opening a note"
      >
        ×
      </button>
    </header>
    <p class="text" id="note-choice-why" data-testid="note-choice-why">
      {#if found.cut}
        Tandem stopped looking in {found.folder} early, so there may be more than these.
      {:else if found.more}
        {found.folder} has more notes with this name than these {found.matches.length}.
      {:else}
        {found.folder} has {found.matches.length} notes with this name.
      {/if}
    </p>
    <ul>
      {#each found.matches as note (note.filePath)}
        <li>
          <button type="button" data-testid="note-choice-item" onclick={() => onChoose(note)}>
            {note.shown}
          </button>
        </li>
      {/each}
    </ul>
  </div>
</div>

<style>
  .modal-backdrop {
    position: fixed;
    inset: 0;
    background: color-mix(in srgb, var(--tandem-bg) 70%, transparent);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: var(--tandem-z-above-titlebar);
  }

  .note-choice {
    width: min(480px, 92vw);
    max-height: min(70vh, 560px);
    display: flex;
    flex-direction: column;
    overflow: hidden;
    background-color: var(--tandem-surface);
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-5);
    box-shadow: var(--tandem-shadow-3);
  }

  .modal-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--tandem-space-3);
    padding: 20px 24px 8px;
  }

  .modal-header h2 {
    margin: 0;
    font-size: 16px;
    font-weight: 600;
    color: var(--tandem-fg);
    overflow-wrap: anywhere;
  }

  .modal-close {
    flex: 0 0 auto;
    display: grid;
    place-items: center;
    width: 28px;
    height: 28px;
    padding: 0;
    background: none;
    border: 1px solid transparent;
    border-radius: var(--tandem-r-2);
    color: var(--tandem-fg-subtle);
    font-size: 18px;
    line-height: 1;
    cursor: pointer;
  }
  .modal-close:hover,
  .modal-close:focus-visible {
    color: var(--tandem-fg);
    background: var(--tandem-surface-sunk);
    outline: none;
  }

  .text {
    margin: 0;
    padding: 0 24px 12px;
    font-size: var(--tandem-text-sm);
    line-height: 1.5;
    color: var(--tandem-fg-muted);
  }

  ul {
    margin: 0;
    padding: 0 16px 16px;
    overflow-y: auto;
    list-style: none;
  }

  li button {
    width: 100%;
    min-height: 36px;
    padding: 8px;
    background: none;
    border: 1px solid transparent;
    border-radius: var(--tandem-r-2);
    color: var(--tandem-fg);
    font: inherit;
    font-size: var(--tandem-text-sm);
    text-align: left;
    overflow-wrap: anywhere;
    cursor: pointer;
  }
  /* Not only when `focus-visible`: a click opened this, and Enter takes the one in focus. */
  li button:hover,
  li button:focus {
    background: var(--tandem-surface-sunk);
    border-color: var(--tandem-accent);
    outline: none;
  }
</style>
