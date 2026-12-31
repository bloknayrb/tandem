<script lang="ts">
import { untrack } from "svelte";
import type { AcpPermissionRequestView } from "../../shared/acp/contract";
import { AI_OFF_TITLE } from "../utils/license-ui";
import { blockedText, permissionAction, savingText } from "./acp-permission-text";

/**
 * The managed agent's permission card in chat (ADR-060 D6).
 *
 * - One card, built from what Tandem looked up. The agent's own words come last
 *   and are labelled as its own; button labels are always Tandem's.
 * - Everything is plain text, whole: nothing is cut off with an ellipsis.
 * - Allow works only once the card has been on screen for a moment and has been
 *   scrolled to its end, so a click meant for something else cannot give it,
 *   and nobody allows text they were not shown. The moment starts again when the
 *   user comes back to the window, so the click that brings Tandem forward
 *   cannot give it either. While it is off, the card says why. It is never
 *   focused by us.
 * - Deny always works, also without a licence.
 */

interface Props {
  card: AcpPermissionRequestView | null;
  agentName: string;
  waiting: number;
  aiDisabled: boolean;
  decidingId?: string | null;
  error?: string | null;
  onDecide: (
    requestId: string,
    outcome: "selected" | "cancelled",
    optionId?: string,
    digest?: string,
  ) => void | Promise<unknown>;
}

let {
  card,
  agentName,
  waiting,
  aiDisabled,
  decidingId = null,
  error = null,
  onDecide,
}: Props = $props();

const SETTLE_MS = 700;

let body = $state<HTMLElement | null>(null);
/** The content that has been up for `SETTLE_MS`, and the one read to its end. */
let settled = $state<string | null>(null);
let readToEnd = $state<string | null>(null);
/** False while the chat is behind another tab: nobody can read the card then,
 *  and without a height it would measure as read to its end. */
let onScreen = $state(false);
/** How often the user came back to this window. */
let returns = $state(0);

const content = $derived(card ? `${card.requestId}:${card.digest}` : null);
const allow = $derived(card?.options.find((o) => o.kind === "allow_once"));
const busy = $derived(card !== null && decidingId === card.requestId);
const unread = $derived(readToEnd !== content);
const mayAllow = $derived(!busy && !aiDisabled && !card?.blocked && settled === content && !unread);
const saving = $derived(savingText(card?.target?.saving, agentName));

const uid = $props.id();
/** Why Allow stays off, whatever the user reads. */
const off = $derived.by(() => {
  if (card?.blocked) return { why: "blocked", text: blockedText(card.blocked, agentName) };
  return aiDisabled ? { why: "ai-off", text: AI_OFF_TITLE } : null;
});
/** That there is more to read, and what reading it does. */
const more = $derived.by(() => {
  if (!unread) return null;
  return allow && !off ? "Scroll to the end to turn on Allow once." : "Scroll to see the rest.";
});
const moreId = `${uid}-more`;
const offId = `${uid}-off`;

/** Beside its name, so that a small change fits without scrolling. */
function isShort(value: string): boolean {
  return value.length <= 24 && !/[\n\t]/.test(value);
}

$effect(() => {
  void returns;
  settled = null;
  const shown = onScreen ? content : null;
  if (shown === null) return;
  const timer = setTimeout(() => {
    settled = shown;
  }, SETTLE_MS);
  return () => clearTimeout(timer);
});

function measure(): void {
  if (!body) return;
  onScreen = body.clientHeight > 0;
  if (!onScreen) return;
  if (body.scrollHeight - body.scrollTop - body.clientHeight <= 2) readToEnd = content;
}

$effect(() => {
  if (content === null || !body) return;
  const el = body;
  el.scrollTop = 0;
  // Untracked: it reads what it writes, and a rerun would scroll back to the top.
  untrack(measure);
  // A wider panel may show all of it without scrolling, and the tab may open.
  const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
  observer?.observe(el);
  return () => observer?.disconnect();
});
</script>

<svelte:window onfocus={() => returns++} />

{#if card || error}
  <div
    class="acp-perm-dock"
    data-testid="acp-permission-dock"
    role="region"
    aria-label="{agentName} permission request"
  >
    {#if error}
      <div class="acp-perm-error" role="alert" data-testid="acp-permission-error">{error}</div>
    {/if}
    {#if card}
      <div class="acp-perm-card" data-testid="acp-permission-card" data-request-id={card.requestId}>
        <div class="acp-perm-scroll">
          <!-- svelte-ignore a11y_no_noninteractive_tabindex (a scrolling region must be reachable by keyboard) -->
          <div
            class="acp-perm-body"
            bind:this={body}
            onscroll={measure}
            tabindex="0"
            role="group"
            aria-label="What {agentName} wants to do"
            aria-describedby={more ? moreId : undefined}
          >
            <div class="acp-perm-title" data-testid="acp-permission-title">
              {agentName} wants to {permissionAction(card.tool)}
              {#if card.target}<strong>{card.target.name}</strong>{:else}something{/if}
            </div>
            {#if card.target?.detail}
              <div class="acp-perm-detail" data-testid="acp-permission-target">
                {card.target.detail}
              </div>
            {/if}
            {#if saving}
              <div class="acp-perm-saving" data-testid="acp-permission-saving">{saving}</div>
            {/if}
            {#if card.fields.length > 0}
              <dl class="acp-perm-fields" data-testid="acp-permission-fields">
                {#each card.fields as field, i (i)}
                  <div class="acp-perm-field" class:acp-perm-field-short={isShort(field.value)}>
                    <dt>{field.name}</dt>
                    <dd>{field.value}</dd>
                  </div>
                {/each}
              </dl>
            {/if}
            {#if card.agentTitle}
              <div class="acp-perm-agent">{agentName} describes this as: {card.agentTitle}</div>
            {/if}
          </div>
          {#if more}
            <!-- Over the text, not under it: a line of its own could be what makes a card too tall. -->
            <div class="acp-perm-more" id={moreId} data-testid="acp-permission-more">{more}</div>
          {/if}
        </div>
        {#if off?.why === "blocked"}
          <div class="acp-perm-note" id={offId} data-testid="acp-permission-blocked">{off.text}</div>
        {:else if off?.why === "ai-off"}
          <div class="acp-perm-note" id={offId} data-testid="acp-permission-ai-off">{off.text}</div>
        {/if}
        <div class="acp-perm-actions">
          {#if allow}
            <button
              type="button"
              class="acp-perm-btn acp-perm-btn-allow"
              data-testid="acp-permission-btn-allow"
              disabled={!mayAllow}
              title={off?.text ?? more}
              aria-describedby={off ? offId : more ? moreId : undefined}
              onclick={() => onDecide(card.requestId, "selected", allow.optionId, card.digest)}
            >
              Allow once
            </button>
          {/if}
          <button
            type="button"
            class="acp-perm-btn acp-perm-btn-deny"
            data-testid="acp-permission-btn-deny"
            disabled={busy}
            onclick={() => onDecide(card.requestId, "cancelled")}
          >
            Deny
          </button>
          {#if waiting > 0}
            <span class="acp-perm-waiting" data-testid="acp-permission-waiting">
              {waiting} more waiting
            </span>
          {/if}
        </div>
      </div>
    {/if}
  </div>
{/if}

<style>
  .acp-perm-dock {
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-2);
    /* Room for a one-word change with some to spare, without pushing the message
       box out of a short window. */
    max-height: max(45%, min(60%, 100% - 240px));
    padding: var(--tandem-space-2) var(--tandem-space-3);
    border-top: 1px solid var(--tandem-border);
    background: var(--tandem-surface-muted);
  }
  .acp-perm-error {
    font-size: var(--tandem-text-xs);
    color: var(--tandem-error-fg-strong);
  }
  .acp-perm-card {
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-1);
    min-height: 0;
    padding: var(--tandem-space-2) var(--tandem-space-3);
    border: 1px solid var(--tandem-accent-border);
    border-radius: var(--tandem-r-3);
    background: var(--tandem-surface);
    box-shadow: var(--tandem-shadow-1);
  }
  .acp-perm-scroll {
    position: relative;
    display: flex;
    flex-direction: column;
    min-height: 0;
  }
  .acp-perm-more {
    position: absolute;
    inset: auto 0 0;
    padding-top: var(--tandem-space-4);
    background: linear-gradient(to bottom, transparent, var(--tandem-surface) var(--tandem-space-4));
    pointer-events: none;
    font-size: var(--tandem-text-xs);
    font-weight: 600;
    color: var(--tandem-fg);
  }
  /* Forced colors drop the gradient, and the hint would sit on bare text. */
  @media (forced-colors: active) {
    .acp-perm-more {
      padding-top: 0;
      background: Canvas;
    }
  }
  .acp-perm-body {
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-1);
    min-height: 0;
    overflow-y: auto;
    /* So that paging by keyboard doesn't leave lines under the hint. */
    scroll-padding-bottom: var(--tandem-space-7);
  }
  .acp-perm-title {
    font-size: var(--tandem-text-sm);
    color: var(--tandem-fg);
    overflow-wrap: anywhere;
  }
  .acp-perm-detail {
    font-size: var(--tandem-text-xs);
    color: var(--tandem-fg-muted);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .acp-perm-fields {
    margin: 0;
    font-size: var(--tandem-text-xs);
  }
  .acp-perm-field {
    margin-top: var(--tandem-space-1);
  }
  /* The value drops below its name again when the panel is too narrow. */
  .acp-perm-field-short {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    column-gap: var(--tandem-space-2);
  }
  .acp-perm-field-short dt {
    flex: 0 0 6.5em;
  }
  .acp-perm-field-short dd {
    flex: 1 1 8em;
    min-width: 0;
  }
  .acp-perm-fields dt {
    color: var(--tandem-fg-muted);
  }
  .acp-perm-fields dd {
    margin: 0;
    padding: var(--tandem-space-1) var(--tandem-space-2);
    border: 1px solid var(--tandem-border);
    border-radius: var(--tandem-r-2);
    background: var(--tandem-surface-muted);
    color: var(--tandem-fg);
    font-family: var(--tandem-font-mono);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .acp-perm-saving {
    font-size: var(--tandem-text-xs);
    color: var(--tandem-fg);
    overflow-wrap: anywhere;
  }
  .acp-perm-agent,
  .acp-perm-note,
  .acp-perm-waiting {
    font-size: var(--tandem-text-xs);
    color: var(--tandem-fg-muted);
    overflow-wrap: anywhere;
  }
  .acp-perm-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--tandem-space-2);
    margin-top: var(--tandem-space-1);
  }
  .acp-perm-btn {
    border-radius: var(--tandem-r-2);
    padding: var(--tandem-space-1) var(--tandem-space-3);
    font-family: inherit;
    font-size: var(--tandem-text-xs);
    font-weight: 500;
    cursor: pointer;
    border: 1px solid var(--tandem-border);
  }
  .acp-perm-btn-allow {
    background: var(--tandem-accent);
    border-color: var(--tandem-accent);
    color: var(--tandem-accent-fg);
  }
  .acp-perm-btn-deny {
    background: var(--tandem-surface-muted);
    color: var(--tandem-fg);
  }
  .acp-perm-btn:disabled {
    opacity: 0.5;
    cursor: default;
  }
</style>
