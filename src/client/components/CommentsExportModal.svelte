<script lang="ts">
import { untrack } from "svelte";
import {
  type CommentsExportOptions,
  type CommentsExportSnapshot,
  commentsExportStem,
  countExportItems,
  defaultExportOptions,
  renderCommentsExport,
  selectExportItems,
  UNNAMED_REVIEWER,
} from "../panels/comments-export";
import { trapTab } from "../utils/focus-trap.js";
import type { NativeSave } from "../utils/native-save";
import { saveCommentsExport } from "../utils/save-comments-export";
import LiveRegion from "./LiveRegion.svelte";

/**
 * Export comments: one document's review as Markdown, copied or saved by the
 * user. The preview is the exact text that leaves. `snapshot` is frozen by the
 * opener, so neither a new comment nor a tab switch changes what was read.
 */

interface Props {
  /** Open while set. */
  snapshot: CommentsExportSnapshot | null;
  /** No licence: the user can only write notes, so notes are the review. */
  aiOff: boolean;
  /** Paths of the open documents, which a save must not replace. */
  openPaths: readonly string[];
  onClose: () => void;
}

let { snapshot, aiOff, openPaths, onClose }: Props = $props();

let options = $state<CommentsExportOptions>(defaultExportOptions(countExportItems([]), false));
let saving = $state(false);
let status = $state<{ failed: boolean; message: string } | null>(null);

const counts = $derived(countExportItems(snapshot?.items ?? []));
// Of what the other boxes let in, so unticking this one always changes the text.
const resolved = $derived(
  countExportItems(selectExportItems(snapshot?.items ?? [], { ...options, includeResolved: true }))
    .resolved,
);
const selected = $derived(selectExportItems(snapshot?.items ?? [], options).length);
const markdown = $derived(snapshot ? renderCommentsExport(snapshot, options) : "");

const notesLabel = $derived.by(() => {
  const parts: string[] = [];
  if (counts.notes > 0) parts.push(`${counts.notes} ${counts.notes === 1 ? "note" : "notes"}`);
  if (counts.repliesOnlyForUser > 0) {
    parts.push(
      `${counts.repliesOnlyForUser} private ${counts.repliesOnlyForUser === 1 ? "reply" : "replies"}`,
    );
  }
  return parts.join(", ");
});

let dialogEl: HTMLElement | null = $state(null);

$effect.pre(() => {
  const current = snapshot;
  if (current === null) return;
  untrack(() => {
    options = defaultExportOptions(countExportItems(current.items), aiOff);
    status = null;
    saving = false;
  });
});

// Focus: into the dialog on open, back where it was on close.
$effect(() => {
  if (snapshot === null) return;
  const el = untrack(() => dialogEl);
  if (!el) return;
  const prevFocus = document.activeElement;
  el.focus();
  const onFocusIn = (e: FocusEvent) => {
    if (!el.contains(e.target as Node)) el.focus();
  };
  document.addEventListener("focusin", onFocusIn);
  return () => {
    document.removeEventListener("focusin", onFocusIn);
    if (prevFocus instanceof HTMLElement && document.contains(prevFocus)) prevFocus.focus();
  };
});

// Capture phase + stopPropagation, as VersionHistoryModal, so the app's global
// Escape handler never sees it.
$effect(() => {
  if (snapshot === null) return;
  const handler = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    if (!untrack(() => saving)) onClose();
  };
  window.addEventListener("keydown", handler, { capture: true });
  return () => window.removeEventListener("keydown", handler, { capture: true });
});

function setOption(key: keyof CommentsExportOptions, value: boolean) {
  options = { ...options, [key]: value };
  status = null;
}

async function copy() {
  try {
    await navigator.clipboard.writeText(markdown);
    status = { failed: false, message: "Copied." };
  } catch {
    status = {
      failed: true,
      message: "Couldn't copy. Select the text above and copy it yourself.",
    };
  }
}

function describe(outcome: NativeSave): { failed: boolean; message: string } | null {
  if (outcome.kind === "cancelled") return null;
  if (outcome.kind === "failed") return { failed: true, message: outcome.message };
  return {
    failed: false,
    message: outcome.kind === "saved" ? `Saved as ${outcome.fileName}.` : "Downloaded.",
  };
}

async function save() {
  if (saving || snapshot === null) return;
  const forSnapshot = snapshot;
  saving = true;
  status = null;
  const outcome = await saveCommentsExport(
    markdown,
    commentsExportStem(forSnapshot.fileName),
    openPaths,
  );
  if (snapshot !== forSnapshot) return;
  saving = false;
  status = describe(outcome);
}

/** True only for a click whose press also began on the backdrop, not a text-selection drag out of the dialog. */
let pressedOnBackdrop = false;
</script>

<LiveRegion srOnly message={status?.message ?? ""} data-testid="comments-export-live" />

{#if snapshot}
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
      aria-labelledby="comments-export-title"
      tabindex="-1"
      bind:this={dialogEl}
      class="comments-export console-window"
      data-testid="comments-export-modal"
      onclick={(e) => e.stopPropagation()}
      onkeydown={(e) => {
        e.stopPropagation();
        trapTab(e, dialogEl);
      }}
    >
      <header class="modal-header">
        <h2 id="comments-export-title">Export comments: {snapshot.fileName}</h2>
        <button
          type="button"
          class="modal-close"
          data-testid="comments-export-close"
          onclick={onClose}
          disabled={saving}
          aria-label="Close export comments"
        >
          ×
        </button>
      </header>
      <div class="modal-content">
        {#if snapshot.items.length === 0}
          <p class="text" data-testid="comments-export-empty">
            This document has no comments, notes or highlights yet.
          </p>
        {:else}
          <p class="text">
            Everything on the whole document, whatever the panel's filter shows. Choose what to
            include:
          </p>
          <div class="choices">
            {#if notesLabel}
              <label>
                <input
                  type="checkbox"
                  data-testid="comments-export-notes"
                  checked={options.includeNotes}
                  onchange={(e) => setOption("includeNotes", e.currentTarget.checked)}
                />
                Private notes ({notesLabel})
              </label>
            {/if}
            {#if counts.highlights > 0}
              <label>
                <input
                  type="checkbox"
                  data-testid="comments-export-highlights"
                  checked={options.includeHighlights}
                  onchange={(e) => setOption("includeHighlights", e.currentTarget.checked)}
                />
                Highlights ({counts.highlights})
              </label>
            {/if}
            {#if resolved > 0}
              <label>
                <input
                  type="checkbox"
                  data-testid="comments-export-resolved"
                  checked={options.includeResolved}
                  onchange={(e) => setOption("includeResolved", e.currentTarget.checked)}
                />
                Items already accepted, declined or resolved ({resolved})
              </label>
            {/if}
          </div>
          {#if selected > 0}
            <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
            <pre
              class="preview"
              tabindex="0"
              role="region"
              aria-label="Preview of the export"
              data-testid="comments-export-preview">{markdown}</pre>
            {#if snapshot.userName === null}
              <p class="hint">
                Your own items are signed "{UNNAMED_REVIEWER}". Set your name in Settings to use it
                here.
              </p>
            {/if}
            <p class="hint">
              An AI that works in the folder you save to can read the file, notes included.
            </p>
          {:else}
            <p class="text" data-testid="comments-export-nothing-selected">
              Nothing is selected. Tick a box above to include it.
            </p>
          {/if}
        {/if}
      </div>
      <footer class="modal-footer">
        <span class="status" class:status--error={status?.failed} data-testid="comments-export-status">
          {status?.message ?? ""}
        </span>
        <button
          type="button"
          class="btn"
          data-testid="comments-export-copy"
          disabled={selected === 0}
          onclick={copy}
        >
          Copy
        </button>
        <button
          type="button"
          class="btn btn--primary"
          data-testid="comments-export-save"
          disabled={selected === 0 || saving}
          onclick={save}
        >
          {saving ? "Saving…" : "Save as Markdown…"}
        </button>
      </footer>
    </div>
  </div>
{/if}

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

  .comments-export {
    width: min(620px, 92vw);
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
    min-height: 0;
    overflow-y: auto;
    padding: 16px 24px;
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-3);
  }

  .text,
  .hint {
    margin: 0;
    font-size: var(--tandem-text-sm);
    color: var(--tandem-fg-muted);
    line-height: 1.5;
  }
  .hint {
    font-size: var(--tandem-text-xs);
  }

  .choices {
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-2);
    font-size: var(--tandem-text-sm);
    color: var(--tandem-fg);
  }
  .choices label {
    display: flex;
    align-items: center;
    gap: var(--tandem-space-2);
    cursor: pointer;
  }

  .preview {
    margin: 0;
    padding: var(--tandem-space-3);
    max-height: 300px;
    overflow: auto;
    flex: 0 0 auto;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    user-select: text;
    font-family: var(--tandem-font-mono);
    font-size: var(--tandem-text-xs);
    line-height: 1.5;
    color: var(--tandem-fg);
    background: var(--tandem-surface-muted);
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-3);
  }
  .preview:focus-visible {
    outline: 2px solid var(--tandem-accent);
    outline-offset: 1px;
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
