<script lang="ts">
import { onDestroy, onMount, tick } from "svelte";
import type * as Y from "yjs";
import type { PageSize, PreparedCopy } from "../../shared/pmd/copy";
import { createExternalConflict } from "../hooks/useExternalConflict.svelte";
import { isTauriRuntime } from "../tauri/runtime";
import { trapTab } from "../utils/focus-trap.js";
import {
  plainCopyName,
  preparePmdCopy,
  savePmdCopy,
  savePmdCopyWhereChosen,
  usualPageSize,
} from "../utils/pmd-copy";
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
 * document. The copy is made on opening and again for every choice, and Save
 * writes the one described here: beside the original, or where the user says
 * when it has no folder (a scratchpad, an upload) or can't be written there.
 * Mounted only while open, so each opening starts afresh.
 */

interface Props {
  documentId: string;
  fileName: string;
  /** Of the original, and of every open document, for the native save window. */
  filePath: string;
  openPaths: readonly string[];
  ydoc: Y.Doc;
  onClose: () => void;
  /** The copy of the document at `original` is saved, and open in a tab of its own. */
  onSaved: (fileName: string, original: string) => void;
  /** It went wrong after the window had gone, so there is nowhere here to say so. */
  onProblem: (message: string) => void;
}

const SIZES = [
  { value: "letter", label: "Letter" },
  { value: "a4", label: "A4" },
] as const;

let { documentId, fileName, filePath, openPaths, ydoc, onClose, onSaved, onProblem }: Props =
  $props();

const desktop = isTauriRuntime();

let pageSize = $state<PageSize>(usualPageSize(navigator.language));
let pictures = $state(true);
/** Raised to make the same copy again. */
let attempt = $state(0);
let made = $state.raw<PreparedCopy | { failed: string } | null>(null);
let saving = $state(false);
let status = $state<{ failed: boolean; message: string } | null>(null);
/** The copy is saved but not open: there is nothing left to do here but read this. */
let ended = $state<{ how: "unopened" | "downloaded"; message: string } | null>(null);
/** Saving beside the original was refused, so the user says where. */
let elsewhere = $state(false);
/** The document has shown a picture, so the choice stays while the copy is made again. */
let sawPictures = $state(false);
let dialogEl: HTMLElement | null = $state(null);
let mainButton: HTMLElement | null = $state(null);
/** Why the copy is being made again, said once it is there to check. */
let whyAgain = "";
let destroyed = false;

const copy = $derived(made && !("failed" in made) ? made : null);
const choosing = $derived(elsewhere || copy?.beside === false);
/** Beside the original it may need a number, which means nothing in another folder. */
const copyName = $derived(elsewhere ? plainCopyName(filePath) : copy?.fileName);
const failure = $derived(made && "failed" in made ? made.failed : null);
const changes = $derived(copy ? changeSentences(copy.report) : []);
const pages = $derived(copy ? pagesSentences(copy.pages, copy.report.boxes) : []);
const put = $derived(copy ? includedPictures(copy) : []);
const left = $derived(copy ? leftPictures(copy.report) : []);

const announced = $derived.by(() => {
  if (ended) return ended.message;
  if (failure) return failure;
  if (status) return status.message;
  return copy ? `The copy is ready. ${pages.join(" ")}` : "Making the copy…";
});

// Read through deriveds: the tab list is rebuilt often, with the same values in it.
const docId = $derived(documentId);
const doc = $derived(ydoc);
/** The file changed on disk and the user hasn't chosen yet which one to keep. */
const question = createExternalConflict(
  () => doc,
  () => docId,
);

const didNotOpen = (name: string) =>
  `The copy was saved as ${name}, but Tandem couldn't open it. You can try opening it yourself.`;

const downloaded = (name: string) =>
  `Your browser is downloading ${name}, and may add a number to its name. To edit it and see its pages, open it in Tandem by its full path. Browse opens a read-only copy without pages.`;

$effect(() => {
  void attempt;
  const abort = new AbortController();
  made = null;
  preparePmdCopy({ documentId: docId, ydoc: doc, pageSize, pictures }, abort.signal).then(
    (answer) => {
      if (abort.signal.aborted) return;
      if (typeof answer === "string") {
        made = { failed: answer };
      } else {
        made = answer;
        if (answer.included.length > 0) sawPictures = true;
        if (whyAgain) status = { failed: false, message: whyAgain };
      }
      whyAgain = "";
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
  whyAgain = "";
  change();
}

function tryAgain() {
  again(() => attempt++);
  // The button that was pressed is gone until there is an answer.
  dialogEl?.focus();
}

async function save() {
  if (saving || !copy || !copyName) return;
  saving = true;
  status = null;
  const { token } = copy;
  const name = copyName;
  // Read now: the tab, and this window with it, can be gone by the time it is saved.
  const original = filePath;
  const outcome = choosing
    ? await savePmdCopyWhereChosen({ token, fileName: name, filePath: original, openPaths })
    : await savePmdCopy(token);
  if (outcome.kind === "saved") onSaved(outcome.fileName, original);
  if (destroyed) {
    if (outcome.kind === "unopened") onProblem(didNotOpen(outcome.fileName));
    if (outcome.kind === "failed" || outcome.kind === "elsewhere") onProblem(outcome.message);
    if (outcome.kind === "again") onProblem("The copy was out of date, so it wasn't saved.");
    return;
  }
  saving = false;
  if (outcome.kind === "saved") {
    onClose();
  } else if (outcome.kind === "again") {
    whyAgain = outcome.message;
    attempt++;
    dialogEl?.focus();
  } else {
    if (outcome.kind === "unopened") {
      ended = { how: "unopened", message: didNotOpen(outcome.fileName) };
    } else if (outcome.kind === "downloaded") {
      ended = { how: "downloaded", message: downloaded(name) };
    } else if (outcome.kind !== "cancelled") {
      elsewhere ||= outcome.kind === "elsewhere";
      status = { failed: true, message: outcome.message };
    }
    // A disabled button loses the focus.
    await tick();
    mainButton?.focus();
  }
}

/** A list long enough to scroll must take the focus, or the keyboard can't reach the rest of it. */
function reachable(list: HTMLElement) {
  if (list.scrollHeight > list.clientHeight) list.tabIndex = 0;
}

/** True only for a click whose press also began on the backdrop, not a text-selection drag out of the dialog. */
let pressedOnBackdrop = false;
</script>

{#snippet names(label: string, list: PictureLine[], which: "in" | "out")}
  <ul class="names" aria-label={label} use:reachable data-testid="pmd-copy-pictures-{which}">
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
    class="pmd-copy console-window"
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
    {#if ended}
      <div class="modal-content">
        {#if ended.how === "unopened"}
          <p class="text" data-testid="pmd-copy-unopened">{ended.message}</p>
        {:else}
          <p class="text" data-testid="pmd-copy-downloaded">{ended.message}</p>
        {/if}
      </div>
      <footer class="modal-footer">
        <button
          type="button"
          class="btn btn--primary"
          data-testid="pmd-copy-done"
          bind:this={mainButton}
          onclick={onClose}
        >
          Close
        </button>
      </footer>
    {:else}
    <div class="modal-content">
      <p class="text">
        A .pmd is one file with its pictures, fonts, and page layout inside. This is a separate
        copy: it saves only when you press Save, and later changes to the original don't reach it.
        Your comments and notes stay with the original.
      </p>
      {#if question.conflict}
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
        {#if sawPictures}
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
          <p class="text" data-testid="pmd-copy-place">
            {#if !choosing}
              It will be saved as <strong>{copyName}</strong> in the same folder as the original.
            {:else if desktop}
              You choose where to save it, under a new name.
            {:else}
              It will be downloaded as <strong>{copyName}</strong>.
            {/if}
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
          bind:this={mainButton}
          onclick={tryAgain}
        >
          Try again
        </button>
      {:else}
        <button
          type="button"
          class="btn btn--primary"
          data-testid="pmd-copy-save"
          bind:this={mainButton}
          disabled={!copy || saving}
          onclick={save}
        >
          {#if saving}
            Saving…
          {:else if !choosing}
            Save copy
          {:else}
            {desktop ? "Save copy as…" : "Download copy"}
          {/if}
        </button>
      {/if}
    </footer>
    {/if}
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
    overflow-wrap: anywhere;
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
  .choices input {
    accent-color: var(--tandem-accent);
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
