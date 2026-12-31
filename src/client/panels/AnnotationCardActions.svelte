<script lang="ts">
import { onDestroy } from "svelte";
import { createAgentLabel } from "../hooks/useAgentLabel.svelte";
import { AI_OFF_TITLE } from "../utils/license-ui";
import { ACCEPT_BLOCKED_REASON } from "./annotation-context-menu";

interface Props {
  annotationId: string;
  annotationType?: string;
  isPending: boolean;
  isEditing: boolean;
  undoable?: boolean;
  onAccept?: (id: string) => void;
  onDismiss?: (id: string) => void;
  /** `dismissLabel(annotation)`: "Hide" on a comment the file holds. */
  dismissText?: string;
  onUndo?: (id: string) => boolean;
  onRemove?: (id: string) => void;
  /** #2360: close the user's own comment (status `dismissed`) without deleting it. */
  onResolve?: (id: string) => void;
  onSendToClaude?: (id: string) => void;
  /**
   * The licence refuses the AI (#1521). "Send to Claude" still renders (the
   * testid set is a contract, Rule 7) but disabled, and its click is a no-op.
   * Required, with no default, so a mount that forgets it fails to compile
   * rather than fail open.
   */
  aiDisabled: boolean;
  /**
   * #1632: `isAcceptBlocked`. The button still renders (Rule 7, and a vanished
   * Accept reads as a bug) but disabled, with the reason beside it.
   */
  acceptBlocked?: boolean;
  /**
   * Remove deletes the whole thread, Claude's replies included, with no undo.
   * When the record has replies the first click only arms the button ("Delete
   * thread?") and a second click within a few seconds deletes (Bryan,
   * 2026-11-05: "yes, inline confirmation"). `needsRemoveConfirm` decides.
   */
  confirmRemove?: boolean;
}

let {
  annotationId,
  annotationType,
  isPending,
  isEditing,
  undoable,
  onAccept,
  onDismiss,
  dismissText = "Dismiss",
  onUndo,
  onRemove,
  onResolve,
  onSendToClaude,
  aiDisabled,
  acceptBlocked = false,
  confirmRemove = false,
}: Props = $props();

/** How long an armed Remove waits for its confirming click. */
const REMOVE_CONFIRM_MS = 5000;
/**
 * A confirming click this soon after arming is ignored: a double-click, or a held
 * Enter key's auto-repeat, would otherwise arm and delete in one gesture.
 */
const REMOVE_CONFIRM_MIN_MS = 400;
let removeArmed = $state(false);
let removeArmedAt = 0;
let removeArmTimer: ReturnType<typeof setTimeout> | null = null;

function disarmRemove() {
  if (removeArmTimer) {
    clearTimeout(removeArmTimer);
    removeArmTimer = null;
  }
  removeArmed = false;
}

function handleRemoveClick(e: MouseEvent) {
  e.stopPropagation();
  if (!onRemove) return;
  if (confirmRemove && !removeArmed) {
    removeArmed = true;
    removeArmedAt = Date.now();
    removeArmTimer = setTimeout(disarmRemove, REMOVE_CONFIRM_MS);
    return;
  }
  if (confirmRemove && (e.detail > 1 || Date.now() - removeArmedAt < REMOVE_CONFIRM_MIN_MS)) {
    return; // the same gesture as the arming click: stay armed
  }
  disarmRemove();
  onRemove(annotationId);
}

function handleRemoveKeydown(e: KeyboardEvent) {
  // A held Enter auto-repeats a click per repeat, and Windows' default repeat
  // delay (~500 ms) outlasts the time guard: drop repeats, so a confirm takes
  // a fresh press.
  if (e.repeat && (e.key === "Enter" || e.key === " ")) {
    e.preventDefault();
    return;
  }
  if (e.key === "Escape" && removeArmed) {
    e.stopPropagation();
    disarmRemove();
  }
}

const removeLabel = $derived(removeArmed ? "Delete thread?" : "Remove");
// The accessible name starts with the visible text (WCAG 2.5.3, label in name).
const removeAria = $derived(
  removeArmed
    ? "Delete thread? Activate again to delete this comment and its replies"
    : confirmRemove
      ? "Remove comment and its replies"
      : undefined,
);
// Announced through a polite live region, since a name change on a focused
// button is not reliably re-read.
const removeStatus = $derived(
  removeArmed ? "Activate Remove again to delete this comment and its replies." : "",
);

const agentLabel = createAgentLabel();
// Per-instance: the same record's card can be mounted in the side panel and a
// margin column at once, and an `id` keyed on the record alone would collide.
const uid = $props.id();
const blockedReasonId = `${uid}-accept-blocked`;

let undoError = $state(false);
let undoTimer: ReturnType<typeof setTimeout> | null = null;

function clearUndoTimer() {
  if (undoTimer) {
    clearTimeout(undoTimer);
    undoTimer = null;
  }
}

function handleUndo(e: MouseEvent) {
  e.stopPropagation();
  if (!onUndo) return;
  const ok = onUndo(annotationId);
  if (ok) {
    clearUndoTimer();
    undoError = false;
    return;
  }
  if (!ok) {
    undoError = true;
    clearUndoTimer();
    undoTimer = setTimeout(() => {
      undoError = false;
      undoTimer = null;
    }, 3000);
  }
}

onDestroy(() => {
  clearUndoTimer();
  disarmRemove();
});
</script>

{#if isPending && !isEditing && (onAccept || onDismiss)}
  <div class="aca-row">
    {#if onAccept}
      <button
        data-testid="accept-btn-{annotationId}"
        class="aca-btn aca-btn--accept"
        disabled={acceptBlocked}
        title={acceptBlocked ? ACCEPT_BLOCKED_REASON : undefined}
        aria-describedby={acceptBlocked ? blockedReasonId : undefined}
        onclick={(e) => {
          e.stopPropagation();
          // `disabled` alone is not a guard: a programmatic click, or a flip
          // between render and click, gets past it.
          if (acceptBlocked) return;
          onAccept!(annotationId);
        }}
      >
        Accept
      </button>
    {/if}
    {#if onDismiss}
      <button
        data-testid="dismiss-btn-{annotationId}"
        class="aca-btn aca-btn--reject"
        onclick={(e) => {
          e.stopPropagation();
          onDismiss!(annotationId);
        }}
      >
        {dismissText}
      </button>
    {/if}
  </div>
  {#if onAccept && acceptBlocked}
    <div
      id={blockedReasonId}
      data-testid="accept-blocked-{annotationId}"
      class="aca-blocked"
    >
      {ACCEPT_BLOCKED_REASON}
    </div>
  {/if}
{:else if isPending && !isEditing && annotationType === "note"}
  <div class="aca-row">
    {#if onRemove}
      <button
        data-testid="archive-btn-{annotationId}"
        class="aca-btn aca-btn--ghost"
        onclick={(e) => {
          e.stopPropagation();
          onRemove!(annotationId);
        }}
      >
        Archive
      </button>
    {/if}
    {#if onSendToClaude}
      <button
        data-testid="send-to-claude-btn-{annotationId}"
        class="aca-btn aca-btn--send"
        disabled={aiDisabled}
        title={aiDisabled ? AI_OFF_TITLE : undefined}
        onclick={(e) => {
          e.stopPropagation();
          // The disabled attribute alone is not a guard: a programmatic click,
          // or a flip between render and click, gets past it (#1521).
          if (aiDisabled) return;
          onSendToClaude!(annotationId);
        }}
      >
        <span class="aca-dest" aria-hidden="true"></span>
        Send to {agentLabel.recipient}
      </button>
    {/if}
  </div>
{:else if isPending && !isEditing && onResolve}
  <!-- #2360: the user's own comment. Resolve is the primary, reversible close;
       Remove is a hard delete with no undo, so it is pushed to the far edge and
       kept quieter, away from where a Resolve click lands. Same .aca-row as the
       other branches so clamped-density bubbles hide it with them. -->
  <div class="aca-row">
    <button
      data-testid="resolve-btn-{annotationId}"
      class="aca-btn aca-btn--resolve"
      onclick={(e) => {
        e.stopPropagation();
        onResolve!(annotationId);
      }}
    >
      Resolve
    </button>
    {#if onRemove}
      <button
        data-testid="remove-btn-{annotationId}"
        class="aca-btn aca-btn--ghost aca-remove aca-push-end"
        class:aca-btn--armed={removeArmed}
        aria-label={removeAria}
        title={removeAria}
        onclick={handleRemoveClick}
        onkeydown={handleRemoveKeydown}
        onblur={disarmRemove}
      >
        {removeLabel}
      </button>
    {/if}
  </div>
{:else if isPending && !isEditing && onRemove}
  <button
    data-testid="remove-btn-{annotationId}"
    class="aca-btn aca-btn--ghost aca-remove aca-standalone"
    class:aca-btn--armed={removeArmed}
    aria-label={removeAria}
    title={removeAria}
    onclick={handleRemoveClick}
    onkeydown={handleRemoveKeydown}
    onblur={disarmRemove}
  >
    {removeLabel}
  </button>
{:else if !isPending && ((undoable && onUndo) || onRemove)}
  <!-- A closed card: Undo while its window lasts, and Remove for the user's own
       resolved comment (#2360), which otherwise has no action once Undo ends or
       the page reloads. One flex row, Undo at the start and Remove at the far
       edge, so a click aimed at Undo can't land on Remove and nothing shifts
       when Undo expires. The error sits under the row, not inside it. -->
  <div class="aca-undo-row">
    {#if undoable && onUndo}
      <button data-testid="undo-btn" class="aca-undo" onclick={handleUndo}>
        Undo
      </button>
    {/if}
    {#if onRemove}
      <button
        data-testid="remove-btn-{annotationId}"
        class="aca-btn aca-btn--ghost aca-remove aca-push-end"
        class:aca-btn--armed={removeArmed}
        aria-label={removeAria}
        title={removeAria}
        onclick={handleRemoveClick}
        onkeydown={handleRemoveKeydown}
        onblur={disarmRemove}
      >
        {removeLabel}
      </button>
    {/if}
    {#if undoError}
      <!-- Inside the row (it wraps to its own line) so the density hide rules
           that cover `.aca-undo-row` cover it too. -->
      <div class="aca-undo-error">
        Can't undo — text has changed.
      </div>
    {/if}
  </div>
{/if}
<span class="aca-sr" role="status" aria-live="polite">{removeStatus}</span>

<style>
  /* Action-row family. All variants share the pill recipe (4×12, r-pill,
     text-xs); per-variant tokens carry the accept/reject/ghost/send semantic
     so the row reads as a coherent set. Hover/:focus-visible states only
     expressible in a <style> block. */
  .aca-row {
    display: flex;
    /* "Send to Assistant" is too wide for the 160px margin band beside another button. */
    flex-wrap: wrap;
    gap: 4px;
    margin-top: 4px;
  }
  .aca-btn {
    padding: 4px 12px;
    font-size: var(--tandem-text-xs);
    border: 1px solid var(--tandem-border-strong);
    border-radius: var(--tandem-r-pill);
    cursor: pointer;
    transition: background 120ms ease, color 120ms ease, transform 120ms var(--tandem-ease-out);
  }
  /* A1 (Phase 4 / #798) — quick press-in on commit. */
  .aca-btn:active {
    transform: scale(0.96);
  }
  .aca-standalone {
    margin-top: 4px;
  }
  .aca-btn--accept {
    background: var(--tandem-success-bg);
    color: var(--tandem-success-fg-strong);
  }
  /* #1632: offered but refused — the target text is gone. Twin of
     `.ct-accept:disabled` in CommentThread.svelte (styles are scoped per
     component); change both together. */
  .aca-btn--accept:disabled {
    cursor: default;
    background: var(--tandem-surface-muted);
    color: var(--tandem-fg-subtle);
  }
  .aca-btn--accept:disabled:active {
    transform: none;
  }
  .aca-blocked {
    margin-top: 4px;
    font-size: var(--tandem-text-xs);
    color: var(--tandem-fg-muted);
  }
  .aca-btn--reject {
    background: var(--tandem-error-bg);
    color: var(--tandem-error-fg-strong);
  }
  .aca-btn--ghost {
    background: var(--tandem-surface-muted);
    color: var(--tandem-fg-muted);
  }
  /* #2360: Resolve reads as the stronger of the two neutral pills (full-strength
     bold text on the muted ground), so it is not a twin of Remove.
     Deliberately not the success tint: that colour means "Accept". */
  .aca-btn--resolve {
    background: var(--tandem-surface-muted);
    color: var(--tandem-fg);
    font-weight: 600;
  }
  .aca-btn--resolve:hover {
    background: var(--tandem-surface-sunk);
  }
  .aca-push-end {
    margin-left: auto;
  }
  /* Armed Remove (a thread is about to be deleted): the error family, so the
     second click reads as the destructive one. */
  .aca-btn--ghost.aca-btn--armed,
  .aca-btn--ghost.aca-btn--armed:hover {
    background: var(--tandem-error-bg);
    color: var(--tandem-error-fg-strong);
    border-color: var(--tandem-error-border);
  }
  .aca-btn--ghost:hover {
    background: var(--tandem-surface-sunk);
    color: var(--tandem-fg);
  }
  /* #1444: colour-neutral, converging on the ghost treatment next to it — the
     accent fill contradicted the composer's coral one for the same action, and
     neither audience is recommended, so neither gets a recommending colour.
     Deliberately NOT folded into .aca-btn--ghost, which is also the standalone
     Remove button on four differently-tinted card types.

     The accent `border-color` is DELETED rather than overridden: .aca-btn's
     :focus-visible below sets that same token as its only signal, so while Send
     carried it at rest, focusing Send produced no visual change at all.

     The flex properties are scoped here, not on .aca-btn — Accept, Reject,
     Archive and Remove share that base and none of them needs to become a flex
     container. `justify-content` is required rather than decorative: <button>'s
     UA text-align stops applying once the element is a flex container. */
  .aca-btn--send {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    background: var(--tandem-surface-muted);
    color: var(--tandem-fg);
  }
  /* Background only — unlike --ghost, rest is already --tandem-fg, so hover
     re-stating the colour would be a no-op. */
  .aca-btn--send:hover:not(:disabled) {
    background: var(--tandem-surface-sunk);
  }
  /* #1521: disabled while the licence refuses the AI. */
  .aca-btn--send:disabled {
    cursor: default;
    color: var(--tandem-fg-subtle);
  }
  /* Twin of .composer-dest in Toolbar.svelte — see the long comment there for
     why the shape (not the colour) is what survives forced colors, why 10px,
     and why the colour is a literal rather than agentColor(). Declared here
     rather than shared because Svelte prunes scoped selectors per component.
     This card renders a lone disc, so the shape reinforces the label rather
     than distinguishing two markers; the composer is where the pair reads. */
  .aca-dest {
    box-sizing: border-box;
    width: 10px;
    height: 10px;
    border-radius: var(--tandem-r-circle);
    border: 2px solid var(--tandem-author-claude);
    background: var(--tandem-author-claude);
    flex-shrink: 0;
  }
  .aca-btn:focus-visible {
    outline: none;
    border-color: var(--tandem-accent-border);
  }
  @media (prefers-reduced-motion: reduce) {
    .aca-btn {
      transition: none;
    }
    .aca-btn:active {
      transform: none;
    }
  }
  :global(body.tandem-reduce-motion) .aca-btn {
    transition: none;
  }
  :global(body.tandem-reduce-motion) .aca-btn:active {
    transform: none;
  }

  .aca-undo-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px;
    margin-top: 4px;
  }
  .aca-undo-row .aca-undo-error {
    flex-basis: 100%;
  }
  .aca-sr {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
  .aca-undo {
    padding: 1px 6px;
    font-size: var(--tandem-text-xs);
    border: none;
    background: none;
    color: var(--tandem-accent);
    cursor: pointer;
    text-decoration: underline;
  }
  .aca-undo-error {
    font-size: var(--tandem-text-xs);
    color: var(--tandem-error-fg-strong);
    margin-top: 2px;
  }
</style>
