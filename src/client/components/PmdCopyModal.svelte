<script lang="ts">
import { onDestroy, onMount } from "svelte";
import type * as Y from "yjs";
import { Y_MAP_DOCUMENT_META, Y_MAP_EXTERNAL_CONFLICT } from "../../shared/constants";
import type { PageSize, PreparedCopy } from "../../shared/pmd/copy";
import { trapTab } from "../utils/focus-trap.js";
import { preparePmdCopy, savePmdCopy, usualPageSize } from "../utils/pmd-copy";
import {
  changeSentences,
  includedPictures,
  leftPictures,
  type PictureLine,
  pagesSentences,
} from "../utils/pmd-copy-words";
import LiveRegion from "./LiveRegion.svelte";

/**
 * Save a copy as Portable Markdown: a new `.pmd` made from one open Markdown
 * file, beside it. The copy is made on opening and again for every choice, and
 * Save writes the one described here. Mounted only while open, so each opening
 * starts afresh.
 */

interface Props {
  documentId: string;
  fileName: string;
  ydoc: Y.Doc;
  onClose: () => void;
  /** The copy is saved, and open in a tab of its own. */
  onSaved: (fileName: string) => void;
}

const SIZES = [
  { value: "letter", label: "Letter" },
  { value: "a4", label: "A4" },
] as const;

let { documentId, fileName, ydoc, onClose, onSaved }: Props = $props();

let pageSize = $state<PageSize>(usualPageSize(navigator.language));
let pictures = $state(true);
/** Raised to make the same copy again. */
let attempt = $state(0);
let made = $state.raw<PreparedCopy | { failed: string } | null>(null);
let saving = $state(false);
let status = $state<{ failed: boolean; message: string } | null>(null);
let dialogEl: HTMLElement | null = $state(null);
let destroyed = false;

const copy = $derived(made && !("failed" in made) ? made : null);
const failure = $derived(made && "failed" in made ? made.failed : null);
const changes = $derived(copy ? changeSentences(copy.report) : []);
const pages = $derived(copy ? pagesSentences(copy.pages) : []);
const put = $derived(copy ? includedPictures(copy) : []);
const left = $derived(copy ? leftPictures(copy.report) : []);
/** Offered once the copy has shown there are any, and kept once turned off. */
const offerPictures = $derived(put.length > 0 || !pictures);

const announced = $derived.by(() => {
  if (status) return status.message;
  if (failure) return failure;
  return copy ? `The copy is ready. ${pages.join(" ")}` : "Making the copy…";
});

// Read through deriveds: the tab list is rebuilt often, with the same values in it.
const docId = $derived(documentId);
const doc = $derived(ydoc);
/** The file changed on disk and the user hasn't chosen yet which one to keep. */
const conflict = $derived(doc.getMap(Y_MAP_DOCUMENT_META).has(Y_MAP_EXTERNAL_CONFLICT));

$effect(() => {
  void attempt;
  const abort = new AbortController();
  made = null;
  preparePmdCopy({ documentId: docId, ydoc: doc, pageSize, pictures }, abort.signal).then(
    (answer) => {
      if (abort.signal.aborted) return;
      made = typeof answer === "string" ? { failed: answer } : answer;
    },
    () => {
      // Aborted: a newer request, or the window is gone.
    },
  );
  return () => abort.abort();
});

onMount(() => {
  const el = dialogEl;
  const before = document.activeElement;
  el?.focus();
  const onFocusIn = (e: FocusEvent) => {
    if (el && !el.contains(e.target as Node)) el.focus();
  };
  // Capture phase + stopPropagation, as VersionHistoryModal, so the app's
  // global Escape handler never sees it.
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    if (!saving) onClose();
  };
  document.addEventListener("focusin", onFocusIn);
  window.addEventListener("keydown", onKey, { capture: true });
  return () => {
    document.removeEventListener("focusin", onFocusIn);
    window.removeEventListener("keydown", onKey, { capture: true });
    if (before instanceof HTMLElement && document.contains(before)) before.focus();
  };
});

onDestroy(() => {
  destroyed = true;
});

/** A choice changed, or the user asked again: what was said is about the copy before. */
function again(change: () => void) {
  status = null;
  change();
}

async function save() {
  if (saving || !copy) return;
  saving = true;
  status = null;
  const outcome = await savePmdCopy(copy.token);
  if (outcome.kind === "saved") onSaved(outcome.fileName);
  if (destroyed) return;
  saving = false;
  if (outcome.kind === "saved") {
    onClose();
  } else if (outcome.kind === "gone") {
    attempt++;
    status = {
      failed: false,
      message: "That copy had expired, so Tandem made it again. Check it, then press Save copy.",
    };
  } else {
    status = { failed: true, message: outcome.message };
  }
}

/** True only for a click whose press also began on the backdrop, not a text-selection drag out of the dialog. */
let pressedOnBackdrop = false;
</script>

{#snippet names(label: string, list: PictureLine[], which: "in" | "out")}
  <!-- A long list scrolls, so it must take the focus. -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <ul class="names" aria-label={label} tabindex={list.length > 5 ? 0 : undefined} data-testid="pmd-copy-pictures-{which}">
    {#each list as { name, note }}
      <li>{name} <span class="note">{note}</span></li>
    {/each}
  </ul>
{/snippet}

<LiveRegion srOnly message={announced} data-testid="pmd-copy-live" />

<div
  role="presentation"
  class="modal-backdrop"
  onpointerdown={(e) => (pressedOnBackdrop = e.target === e.currentTarget)}
  onclick={(e) => {
    if (e.target === e.currentTarget && pressedOnBackdrop && !saving) onClose();
    pressedOnBackdrop = false;
  }}
>
  <div
    role="dialog"
    aria-modal="true"
    aria-labelledby="pmd-copy-title"
    tabindex="-1"
    bind:this={dialogEl}
    class="pmd-copy"
    data-testid="pmd-copy-modal"
    onclick={(e) => e.stopPropagation()}
    onkeydown={(e) => {
      e.stopPropagation();
      trapTab(e, dialogEl);
    }}
  >
    <header class="modal-header">
      <h2 id="pmd-copy-title">Save a copy as Portable Markdown: {fileName}</h2>
      <button
        type="button"
        class="modal-close"
        data-testid="pmd-copy-close"
        onclick={onClose}
        disabled={saving}
        aria-label="Close save a copy as Portable Markdown"
      >
        ×
      </button>
    </header>
    <div class="modal-content">
      <p class="text">
        A .pmd is one file with its pictures, fonts, and page layout inside. This is a separate
        copy: it saves only when you press Save, and later changes to the original don't reach it.
        Your comments and notes stay with the original.
      </p>
      {#if conflict}
        <p class="text" data-testid="pmd-copy-conflict">
          This file has also changed on disk. The copy is made from what's on your screen.
        </p>
      {/if}
      <div class="choices">
        <div class="sizes" role="radiogroup" aria-labelledby="pmd-copy-size-label">
          <span id="pmd-copy-size-label">Page size</span>
          {#each SIZES as { value, label }}
            <label>
              <input
                type="radio"
                name="pmd-copy-page-size"
                data-testid="pmd-copy-size-{value}"
                checked={pageSize === value}
                disabled={saving}
                onchange={() => again(() => (pageSize = value))}
              />
              {label}
            </label>
          {/each}
        </div>
        {#if offerPictures}
          <label>
            <input
              type="checkbox"
              data-testid="pmd-copy-pictures"
              checked={pictures}
              disabled={saving}
              onchange={(e) => again(() => (pictures = e.currentTarget.checked))}
            />
            Include pictures
          </label>
        {/if}
      </div>

      {#if failure}
        <p class="text" data-testid="pmd-copy-failure">{failure}</p>
      {:else if copy}
        <div class="report" data-testid="pmd-copy-report">
          {#each pages as sentence}
            <p class="text">{sentence}</p>
          {/each}
          {#if put.length > 0}
            <h3>Pictures in the copy</h3>
            <p class="text">
              Anyone you give the copy to gets these. Hidden details such as where a photo was taken
              are taken out.
            </p>
            {@render names("Pictures in the copy", put, "in")}
          {/if}
          {#if left.length > 0}
            <h3>Pictures left out</h3>
            {@render names("Pictures left out", left, "out")}
          {/if}
          {#if changes.length > 0}
            <h3>What changes in the copy</h3>
            <ul class="sentences" data-testid="pmd-copy-changes">
              {#each changes as sentence}
                <li>{sentence}</li>
              {/each}
            </ul>
          {/if}
          <p class="text">
            It will be saved as <strong>{copy.fileName}</strong> in the same folder as the original.
          </p>
        </div>
      {:else}
        <p class="text" data-testid="pmd-copy-making">Making the copy…</p>
      {/if}
    </div>
    <footer class="modal-footer">
      <span class="status" class:status--error={status?.failed} data-testid="pmd-copy-status">
        {status?.message ?? ""}
      </span>
      <button type="button" class="btn" data-testid="pmd-copy-cancel" disabled={saving} onclick={onClose}>
        Cancel
      </button>
      {#if failure}
        <button
          type="button"
          class="btn btn--primary"
          data-testid="pmd-copy-again"
          onclick={() => again(() => attempt++)}
        >
          Try again
        </button>
      {:else}
        <button
          type="button"
          class="btn btn--primary"
          data-testid="pmd-copy-save"
          disabled={!copy || saving}
          onclick={save}
        >
          {saving ? "Saving…" : "Save copy"}
        </button>
      {/if}
    </footer>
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

  .pmd-copy {
    width: min(560px, 92vw);
    max-height: min(82vh, 720px);
    overflow: hidden;
    display: flex;
    flex-direction: column;
    background-color: var(--tandem-surface);
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-5);
    box-shadow: var(--tandem-shadow-3);
  }

  .modal-header,
  .modal-footer {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    gap: var(--tandem-space-3);
  }
  .modal-header {
    justify-content: space-between;
    padding: 20px 24px 14px;
    border-bottom: 1px solid var(--tandem-border);
  }
  .modal-footer {
    flex-wrap: wrap;
    justify-content: flex-end;
    padding: 12px 24px;
    border-top: 1px solid var(--tandem-border);
  }

  .modal-header h2 {
    margin: 0;
    font-size: 16px;
    font-weight: 600;
    color: var(--tandem-fg);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .modal-close {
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
    flex: 0 0 auto;
  }
  .modal-close:hover:not(:disabled),
  .modal-close:focus-visible {
    color: var(--tandem-fg);
    background: var(--tandem-surface-sunk);
    outline: none;
  }

  .modal-content {
    flex: 1 1 auto;
    /* Little enough to fit a short window; steady while a choice is being tried. */
    min-height: min(240px, 40vh);
    overflow-y: auto;
    padding: 16px 24px;
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-3);
  }

  .text {
    margin: 0;
    font-size: var(--tandem-text-sm);
    color: var(--tandem-fg-muted);
    line-height: 1.5;
  }

  .choices {
    display: flex;
    flex-wrap: wrap;
    gap: var(--tandem-space-2) var(--tandem-space-4);
    margin: 0;
    padding: 0;
    border: 0;
    font-size: var(--tandem-text-sm);
    color: var(--tandem-fg);
  }
  .sizes {
    display: flex;
    gap: var(--tandem-space-3);
  }
  .choices label {
    display: flex;
    align-items: center;
    gap: var(--tandem-space-2);
    cursor: pointer;
  }

  .names {
    margin: 0;
    padding: var(--tandem-space-2) var(--tandem-space-3);
    max-height: 150px;
    overflow-y: auto;
    flex: 0 0 auto;
    list-style: none;
    font-size: var(--tandem-text-sm);
    line-height: 1.5;
    color: var(--tandem-fg);
    background: var(--tandem-surface-muted);
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-3);
  }
  .names:focus-visible {
    outline: 2px solid var(--tandem-accent);
    outline-offset: 1px;
  }
  .names li {
    overflow-wrap: anywhere;
  }
  .names .note {
    color: var(--tandem-fg-muted);
  }

  .report {
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-2);
  }

  .sentences {
    margin: 0;
    padding-inline-start: 18px;
    font-size: var(--tandem-text-sm);
    line-height: 1.5;
    color: var(--tandem-fg);
  }

  h3 {
    margin: 0;
    font-size: var(--tandem-text-sm);
    font-weight: 600;
    color: var(--tandem-fg);
  }

  .status {
    flex: 1 1 160px;
    font-size: var(--tandem-text-sm);
    color: var(--tandem-fg-muted);
  }
  .status--error {
    color: var(--tandem-error-fg-strong);
  }

  .btn {
    font: inherit;
    font-size: var(--tandem-text-sm);
    padding: 4px 12px;
    border-radius: var(--tandem-r-2);
    border: 1px solid var(--tandem-border);
    background: var(--tandem-surface);
    color: var(--tandem-fg);
    cursor: pointer;
  }
  .btn:hover:not(:disabled) {
    background: var(--tandem-surface-sunk);
  }
  .btn:focus-visible {
    outline: 2px solid var(--tandem-accent);
    outline-offset: 1px;
  }
  .btn:disabled {
    opacity: 0.6;
    cursor: default;
  }
  .btn--primary {
    background: var(--tandem-accent);
    border-color: var(--tandem-accent);
    color: var(--tandem-accent-fg);
  }
  .btn--primary:hover:not(:disabled) {
    background: var(--tandem-accent);
    filter: brightness(1.05);
  }
</style>
