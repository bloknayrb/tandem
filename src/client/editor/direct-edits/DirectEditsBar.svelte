<script lang="ts">
import type { Editor } from "@tiptap/core";
import { onDestroy, untrack } from "svelte";
import { reviewDirectEdits } from "../../hooks/useReviewDirectEdits.svelte";
import { createTandemSettings } from "../../hooks/useTandemSettings.svelte";
import { motionOff } from "../../panels/cardMotion";
import { createCoalescingTick } from "../../utils/coalescing-tick";
import { expandSectionsAround } from "../extensions/heading-collapse";
import { announceEdit, describeEdit, editCount } from "./describe";
import type { ReviewItem } from "./put-back";
import { createDirectEditsReview, type DirectEditsReview, type ReviewOutcome } from "./review";

/**
 * Steps through what the AI changed in the document by itself: keep each edit,
 * or put it back. Shows only while the setting is on and an edit waits (or the
 * last answer can still be undone).
 */
let { editor }: { editor: Editor | null } = $props();

/** How long the last answer, and its Undo, stay up. */
const OUTCOME_MS = 10_000;

const settingsState = createTandemSettings();
let review = $state.raw<DirectEditsReview | null>(null);
let tick = $state(0);
let outcome = $state.raw<{ text: string; undo?: ReviewOutcome["undo"] } | null>(null);
let outcomeTimer: ReturnType<typeof setTimeout> | undefined;
let bar = $state<HTMLElement | null>(null);
/** What a screen reader is told after a step. Only then: the count also changes when the AI edits. */
let stepped = $state("");

// The review reports from inside editor and Yjs events, where `$state` must not
// be written.
const bump = createCoalescingTick(() => tick++);

const view = $derived.by(() => {
  void tick;
  const items = review?.items ?? [];
  const current = review?.current ?? null;
  return {
    items,
    current,
    position: current ? items.indexOf(current) + 1 : 0,
    description: current && describeEdit(current),
    editable: editor?.isEditable ?? false,
    canPutBack: items.some((item) => item.range),
  };
});

$effect(() => {
  const ed = editor;
  if (!ed || !reviewDirectEdits.on) return;
  const created = untrack(() => createDirectEditsReview(ed, { onChange: bump, onReveal: reveal }));
  review = created;
  return () => {
    untrack(() => created?.destroy());
    review = null;
    say(null);
  };
});
onDestroy(() => clearTimeout(outcomeTimer));

/** Scroll to an edit. Focus and selection stay put, so the bar's buttons can be pressed again. */
function reveal(item: ReviewItem) {
  const ed = editor;
  if (!ed || !item.near) return;
  expandSectionsAround(ed.view, item.near.from);
  const { node, offset } = ed.view.domAtPos(item.near.from);
  const at = node.childNodes[offset] ?? node;
  const element = at instanceof HTMLElement ? at : at.parentElement;
  const still = motionOff(settingsState.settings.reduceMotion);
  element?.scrollIntoView({ block: "center", behavior: still ? "auto" : "smooth" });
}

function say(next: typeof outcome) {
  clearTimeout(outcomeTimer);
  outcome = next;
  // Never from under someone who is about to press Undo.
  const expire = () => {
    if (bar?.matches(":hover, :focus-within")) outcomeTimer = setTimeout(expire, OUTCOME_MS);
    else outcome = null;
  };
  if (next) outcomeTimer = setTimeout(expire, OUTCOME_MS);
}

function step(by: number) {
  review?.step(by);
  const { items = [], current = null } = review ?? {};
  stepped = current ? announceEdit(current, items.indexOf(current) + 1, items.length) : "";
}

function finish(result: ReviewOutcome | null, asked: number, refused?: string) {
  if (!result) {
    say(refused ? { text: refused } : null);
    return;
  }
  const { action, count, undo } = result;
  const left = asked - count;
  const done = `${editCount(count)} ${action === "keep" ? "kept" : "put back"}.`;
  say({ text: left > 0 ? `${done} ${left} couldn't be, and still wait.` : done, undo });
  keepFocus();
}

const idsOf = (items: readonly ReviewItem[]) => items.map((item) => item.record.id);
const keep = (items: readonly ReviewItem[]) =>
  finish(review?.keep(idsOf(items)) ?? null, items.length);
const putBack = (items: readonly ReviewItem[]) =>
  finish(review?.putBack(idsOf(items)) ?? null, items.length, "Nothing could be put back.");

function undo() {
  const undone = outcome?.undo?.();
  say(
    undone ? null : { text: "That can't be undone from here any more. Use the editor's own undo." },
  );
  keepFocus();
}

/** The pressed button may be gone after the last edit: don't drop a keyboard user on the page. */
function keepFocus() {
  if (!bar?.contains(document.activeElement)) return;
  requestAnimationFrame(() => {
    if (document.activeElement && document.activeElement !== document.body) return;
    const button = bar?.querySelector<HTMLButtonElement>("button:not(:disabled)");
    if (button) button.focus();
    else editor?.view.focus();
  });
}
</script>

{#if review && (view.current || outcome)}
  <section class="de console-bar" aria-label="The AI's direct edits" data-testid="direct-edits-bar" bind:this={bar}>
    {#if view.current && view.description}
      {@const { label, before, blocked } = view.description}
      <div class="de-row">
        <button
          class="de-step"
          data-testid="direct-edits-previous"
          aria-label="Previous edit"
          title="Previous edit"
          onclick={() => step(-1)}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m18 15-6-6-6 6" /></svg>
        </button>
        <button
          class="de-step"
          data-testid="direct-edits-next"
          aria-label="Next edit"
          title="Next edit"
          onclick={() => step(1)}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
        </button>
        <span class="de-title" data-testid="direct-edits-position">
          AI edit {view.position} of {view.items.length}
        </span>
        {#if view.items.length > 1}
          <button class="de-btn" data-testid="direct-edits-keep-all" onclick={() => keep(view.items)}>
            Keep all
          </button>
          <button
            class="de-btn"
            data-testid="direct-edits-put-back-all"
            disabled={!view.editable || !view.canPutBack}
            onclick={() => putBack(view.items)}
          >
            Put all back
          </button>
        {/if}
      </div>
      <div class="de-body">
        <div class="de-label" data-testid="direct-edits-label">{label}</div>
        {#if before}
          <!-- Scrolls when long, so the keyboard has to be able to reach it. -->
          <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
          <div class="de-before" data-testid="direct-edits-before" role="group" aria-label={label} tabindex="0">{before}</div>
        {/if}
        {#if blocked}
          <div class="de-label" data-testid="direct-edits-blocked">{blocked}</div>
        {:else if !view.editable}
          <div class="de-label">This document is read-only, so nothing can be put back.</div>
        {/if}
      </div>
    {/if}
    <div class="de-spoken" role="status">{stepped}</div>
    <div class="de-row de-foot">
      <span class="de-outcome" role="status" data-testid="direct-edits-outcome">{outcome?.text ?? ""}</span>
      {#if outcome?.undo}
        <button class="de-btn" data-testid="direct-edits-undo" onclick={undo}>Undo</button>
      {/if}
      {#if view.current}
        {@const item = view.current}
        {#if item.range}
          <button
            class="de-btn"
            data-testid="direct-edits-put-back"
            disabled={!view.editable}
            onclick={() => putBack([item])}
          >
            Put back
          </button>
        {/if}
        <button class="de-btn primary" data-testid="direct-edits-keep" onclick={() => keep([item])}>
          {item.range ? "Keep" : "Dismiss"}
        </button>
      {/if}
    </div>
  </section>
{/if}

<style>
  /* Same family as the find bar: a card floating over the editor column (the
     App.svelte wrapper is the non-scrolling offset parent), above the status
     and activity pills. */
  .de {
    position: absolute;
    bottom: var(--tandem-status-clearance-total);
    left: 50%;
    transform: translateX(-50%);
    z-index: var(--tandem-z-overlay);
    width: 440px;
    max-width: calc(100% - 24px);
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    background: var(--tandem-surface);
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-4);
    box-shadow: var(--tandem-shadow-2);
    font-family: var(--tandem-font-sans);
    font-size: var(--tandem-text-sm);
    color: var(--tandem-fg);
    overflow: hidden;
  }
  /* That theme already ends the column above the pills. */
  :global(:root[data-theme="console"]) .de {
    bottom: var(--tandem-space-2);
  }
  .de-spoken {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
  .de-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--tandem-space-1);
    padding: var(--tandem-space-2) var(--tandem-space-3);
  }
  .de-title,
  .de-outcome {
    flex: 1;
    min-width: 0;
  }
  .de-title {
    font-weight: 600;
    padding-left: var(--tandem-space-1);
  }
  .de-outcome {
    color: var(--tandem-fg-muted);
  }
  .de-body {
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-1);
    padding: 0 var(--tandem-space-3) var(--tandem-space-2);
  }
  .de-label {
    font-size: var(--tandem-text-xs);
    color: var(--tandem-fg-muted);
  }
  .de-before {
    max-height: 7.5em;
    overflow-y: auto;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    line-height: 1.5;
    padding: var(--tandem-space-1) var(--tandem-space-2);
    background: var(--tandem-surface-sunk);
    border-radius: var(--tandem-r-2);
  }
  .de-foot {
    border-top: 1px solid var(--tandem-border);
    background: var(--tandem-surface-muted);
  }
  .de-foot:first-child {
    border-top: none;
  }
  .de-step {
    width: 24px;
    height: 24px;
    display: grid;
    place-items: center;
    border: none;
    border-radius: var(--tandem-r-3);
    background: transparent;
    color: var(--tandem-fg-muted);
    cursor: pointer;
  }
  .de-btn {
    min-height: 26px;
    padding: 0 10px;
    font: inherit;
    font-size: var(--tandem-text-xs);
    font-weight: 500;
    white-space: nowrap;
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-pill);
    background: transparent;
    color: var(--tandem-fg);
    cursor: pointer;
  }
  .de-step:hover,
  .de-btn:hover:not(:disabled) {
    background: var(--tandem-surface-sunk);
    color: var(--tandem-fg);
  }
  .de-btn:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .de-btn.primary {
    background: var(--tandem-accent);
    color: var(--tandem-accent-fg);
    border-color: transparent;
  }
  .de-btn.primary:hover {
    filter: brightness(1.08);
    background: var(--tandem-accent);
    color: var(--tandem-accent-fg);
  }
  .de-step:focus-visible,
  .de-btn:focus-visible,
  .de-before:focus-visible {
    outline: 2px solid var(--tandem-accent);
    outline-offset: 1px;
  }
</style>
