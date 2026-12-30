<script lang="ts">
import { tick, untrack } from "svelte";
import { createExternalConflict } from "../hooks/useExternalConflict.svelte";
import { createViewportWidth } from "../hooks/useViewportWidth.svelte";
import type { OpenTab } from "../types";
import { type CompareResult, compareDocument } from "../utils/backups.js";
import { conflictMessage } from "../utils/external-conflict-copy";
import { trapTab } from "../utils/focus-trap.js";
import DiffView from "./DiffView.svelte";
import LiveRegion from "./LiveRegion.svelte";

/**
 * Compare the file on disk with the document now (ADR-057, PR 4), opened from
 * the "changed on disk" banner, so the user can see what Keep or Reload would
 * mean and choose here. Open while `documentId` is set.
 *
 * It closes when the question it was opened for goes away (answered here or in
 * another window), never on the request's own answer: the server also says
 * success when it skipped a stale or busy request.
 */

interface Props {
  documentId: string | null;
  fileName: string;
  /** The document compared, for its Keep and Reload. Without it the window only shows. */
  tab?: OpenTab;
  /** The document in the editor, which gets focus back only if it is the one compared. */
  activeDocumentId?: string | null;
  onClose: () => void;
}

const { documentId, fileName, tab, activeDocumentId, onClose }: Props = $props();

/** From here up the two versions sit side by side; below, one column. */
const SIDE_BY_SIDE_MIN_WIDTH = 900;
const viewport = createViewportWidth();
const sideBySide = $derived(viewport.width >= SIDE_BY_SIDE_MIN_WIDTH);

/** Its own derived: the tab object is replaced on every metadata change, the Y.Doc is not. */
const ydoc = $derived(tab?.ydoc);
// Before the fetch effect below, which reads the pending question.
const question = createExternalConflict(
  () => ydoc,
  () => documentId,
);

const open = $derived(documentId !== null);
let result = $state<CompareResult | null>(null);
let dialogEl: HTMLElement | null = $state(null);
let prevFocus: Element | null = null;
let seq = 0;
/** Which question the comparison was fetched under; `undefined` when there was none. */
let shownFor = $state<number | undefined>(undefined);
/** Plain, not state: this opening has seen a pending question, so its going away closes the window. */
let sawQuestion = false;
/** Plain: the Y.Doc that question was seen in. A replaced one arrives empty, which answers nothing. */
let seenIn: OpenTab["ydoc"] | undefined;
/** Bumped by Refresh: the file on disk may have changed again since opening. */
let refreshes = $state(0);
/** True only for a click whose press also began on the backdrop, not a text-selection drag out of the dialog. */
let pressedOnBackdrop = false;

$effect(() => {
  void refreshes;
  if (documentId === null) {
    sawQuestion = false;
    // Cleared on close, so a later open never mounts (and diffs) a stale result.
    seq++;
    untrack(() => {
      result = null;
    });
    return;
  }
  const forDoc = documentId;
  const mine = ++seq;
  untrack(() => {
    result = null;
    // Untracked: a new question must ask for Refresh, not swap the text the
    // user is reading. Read before the request, so a change during it is stale.
    shownFor = question.conflict?.detectedAt;
  });
  const abort = new AbortController();
  void compareDocument(forDoc, "disk", abort.signal).then((r) => {
    if (mine === seq) result = r;
  });
  // Superseded or closed: the server need not work out what nobody will read.
  return () => abort.abort();
});

$effect(() => {
  if (documentId === null) return;
  if (ydoc !== seenIn) {
    seenIn = ydoc;
    sawQuestion = false;
  }
  if (question.conflict !== null) sawQuestion = true;
  else if (sawQuestion) {
    sawQuestion = false;
    untrack(onClose);
  }
});

/**
 * The file changed again after this comparison was asked for. As far as the
 * file watcher has told us: it reports half a second late, and on some network
 * folders not at all. Keep still backs up what is on disk, and Reload still
 * loads the newest, so a late report costs a trip to Version history. An edit
 * to the document meanwhile (Claude's, say) does not count: Keep keeps the
 * document as it is, and Reload keeps those edits in Version history too.
 */
const stale = $derived(question.conflict !== null && question.conflict.detectedAt !== shownFor);
/** Refresh is for an answer, or for a comparison still on its way that the file has already outrun. */
const canRefresh = $derived(result !== null || stale);
/** A choice belongs to a comparison the user has seen, so none while there isn't one. */
const cannotChoose = $derived(stale || !result?.ok || question.busy);

function unanswered(final?: "file" | "window"): string {
  if (final === "window") return "Close this window and choose from the banner.";
  return final === "file"
    ? "Close this window and choose from the banner, or press Refresh if the file has been put right."
    : "Refresh to compare again, or close this window and choose from the banner.";
}

/** Why there is no choosing yet, or no more: the only thing announced here. */
const blocked = $derived(
  question.conflict === null || !tab
    ? ""
    : stale
      ? shownFor === undefined
        ? "This comparison was made before Tandem noticed a change on disk. Refresh to see it before you choose."
        : "The file changed on disk again. Refresh to see it before you choose."
      : result?.ok === false
        ? unanswered(result.final)
        : "",
);
/** Otherwise what each choice does, which the banner announced and the dialog's description reads. */
const message = $derived(
  blocked ||
    (question.conflict && tab && result === null
      ? "You can choose here once the comparison is shown."
      : question.conflict && tab
        ? conflictMessage(question.conflict, {
            fileName,
            format: tab.format,
            source: tab.source,
            readOnly: tab.readOnly,
            diskUnsafe: result?.ok === true && result.comparison.diskUnsafe,
          })
        : ""),
);
const announcement = $derived([blocked, question.error].filter(Boolean).join(" "));

function choose(choice: "keep" | "reload", discardUnsavedEdits = false) {
  // aria-disabled, not disabled: a disabled button drops keyboard focus.
  if (!cannotChoose) void question.resolve(choice, discardUnsavedEdits);
}

// Focus: into the dialog on open, back where it was on close.
$effect(() => {
  if (!open) return;
  const el = untrack(() => dialogEl);
  if (!el) return;
  prevFocus = document.activeElement;
  const compared = untrack(() => documentId);
  el.focus();
  const onFocusIn = (e: FocusEvent) => {
    if (el && !el.contains(e.target as Node)) el.focus();
  };
  document.addEventListener("focusin", onFocusIn);
  return () => {
    document.removeEventListener("focusin", onFocusIn);
    if (prevFocus instanceof HTMLElement && document.contains(prevFocus)) prevFocus.focus();
    // A choice takes the banner away, and the Compare button that had focus with it.
    void tick().then(() => {
      // Not into another document's editor: the next keys would land there.
      if (document.activeElement !== document.body || activeDocumentId !== compared) return;
      document.querySelector<HTMLElement>(".tiptap")?.focus({ preventScroll: true });
    });
  };
});

// Capture phase + stopPropagation, as HelpModal: the app's Escape never sees it.
$effect(() => {
  if (!open) return;
  const handler = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    onClose();
  };
  window.addEventListener("keydown", handler, { capture: true });
  return () => window.removeEventListener("keydown", handler, { capture: true });
});
</script>

{#if open}
  <div
    role="presentation"
    class="modal-backdrop"
    onpointerdown={(e) => (pressedOnBackdrop = e.target === e.currentTarget)}
    onclick={(e) => {
      if (e.target === e.currentTarget && pressedOnBackdrop) onClose();
      pressedOnBackdrop = false;
    }}
  >
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="compare-title"
      aria-describedby={question.conflict ? "compare-consequence" : undefined}
      tabindex="-1"
      bind:this={dialogEl}
      class="compare-modal console-window"
      class:compare-modal--wide={sideBySide}
      data-testid="compare-modal"
      onclick={(e) => e.stopPropagation()}
      onkeydown={(e) => {
        e.stopPropagation();
        trapTab(e, dialogEl);
      }}
    >
      <header class="modal-header">
        <h2 id="compare-title">Compare with the file on disk: {fileName}</h2>
        <button
          type="button"
          class="modal-btn modal-refresh"
          data-testid="compare-refresh"
          aria-disabled={!canRefresh}
          onclick={() => {
            // aria-disabled, not disabled: a disabled button drops keyboard focus.
            if (canRefresh) refreshes++;
          }}
        >
          Refresh
        </button>
        <button
          type="button"
          class="modal-close"
          data-testid="compare-close"
          onclick={onClose}
          aria-label="Close compare"
        >
          ×
        </button>
      </header>
      <div class="modal-content">
        <DiffView {result} {sideBySide} />
      </div>
      <LiveRegion srOnly message={announcement} data-testid="compare-choice-live" />
      {#if question.conflict}
        <footer class="modal-footer">
          <p
            id="compare-consequence"
            class="consequence"
            aria-hidden="true"
            data-testid="compare-choice-message">{message}</p>
          {#if question.error}
            <p class="consequence consequence--error" aria-hidden="true">{question.error}</p>
          {/if}
          <div class="choices">
            <button
              type="button"
              class="modal-btn"
              data-testid="compare-keep"
              aria-disabled={cannotChoose}
              onclick={() => choose("keep")}
            >
              {question.pending === "keep" ? "Keeping…" : "Keep my edits"}
            </button>
            <button
              type="button"
              class="modal-btn"
              data-testid="compare-reload"
              aria-disabled={cannotChoose}
              onclick={() => choose("reload")}
            >
              {question.pending === "reload" ? "Reloading…" : "Reload from file"}
            </button>
            {#if question.backupFailed}
              <button
                type="button"
                class="modal-btn"
                data-testid="compare-reload-anyway"
                aria-disabled={cannotChoose}
                onclick={() => choose("reload", true)}
              >
                {question.pending === "reload-anyway"
                  ? "Reloading…"
                  : "Reload anyway (your unsaved edits will be lost)"}
              </button>
            {/if}
          </div>
        </footer>
      {/if}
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

  .compare-modal {
    width: min(820px, 94vw);
    max-height: min(86vh, 820px);
    overflow: hidden;
    display: flex;
    flex-direction: column;
    background-color: var(--tandem-surface);
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-5);
    box-shadow: var(--tandem-shadow-3);
  }

  .compare-modal--wide {
    width: min(1120px, 94vw);
  }

  .modal-header {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--tandem-space-4);
    padding: 20px 24px 14px;
    border-bottom: 1px solid var(--tandem-border);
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

  .modal-refresh {
    margin-left: auto;
  }
  .modal-btn {
    flex: 0 0 auto;
    background: none;
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-2);
    color: var(--tandem-fg);
    font-family: inherit;
    font-size: var(--tandem-text-sm);
    padding: 4px 10px;
    cursor: pointer;
  }
  .modal-btn[aria-disabled="true"] {
    cursor: default;
    color: var(--tandem-fg-subtle);
  }
  .modal-btn:hover:not([aria-disabled="true"]),
  .modal-btn:focus-visible {
    background: var(--tandem-surface-sunk);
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
  .modal-close:hover,
  .modal-close:focus-visible {
    color: var(--tandem-fg);
    background: var(--tandem-surface-sunk);
    outline: none;
  }

  .modal-content {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    padding: 16px 24px 24px;
  }

  .modal-footer {
    flex: 0 0 auto;
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-2);
    padding: 14px 24px 18px;
    border-top: 1px solid var(--tandem-border);
  }
  .choices {
    display: flex;
    flex-wrap: wrap;
    gap: var(--tandem-space-2);
  }
  .consequence {
    margin: 0;
    font-size: var(--tandem-text-sm);
    color: var(--tandem-fg-muted);
  }
  .consequence--error {
    color: var(--tandem-error-fg-strong);
  }
</style>
