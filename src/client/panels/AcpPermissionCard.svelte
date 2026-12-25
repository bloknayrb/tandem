<script lang="ts">
import type { AcpPermissionRequestView } from "../../shared/acp/contract";
import { blockedText, permissionAction } from "./acp-permission-text";

/**
 * The managed agent's permission card in chat (ADR-060 D6).
 *
 * - One card, built from what Tandem looked up. The agent's own words come last
 *   and are labelled as its own; button labels are always Tandem's.
 * - Everything is plain text, whole: nothing is cut off with an ellipsis.
 * - Allow works only once the card has been on screen for a moment and has been
 *   scrolled to its end, so a click meant for something else cannot give it.
 *   It is never focused by us.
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

const content = $derived(card ? `${card.requestId}:${card.digest}` : null);
const allow = $derived(card?.options.find((o) => o.kind === "allow_once"));
const busy = $derived(card !== null && decidingId === card.requestId);
const mayAllow = $derived(
  !busy && !aiDisabled && !card?.blocked && settled === content && readToEnd === content,
);

$effect(() => {
  const shown = content;
  if (shown === null) return;
  const timer = setTimeout(() => {
    settled = shown;
  }, SETTLE_MS);
  return () => clearTimeout(timer);
});

function noteScroll(): void {
  if (!body) return;
  if (body.scrollHeight - body.scrollTop - body.clientHeight <= 2) readToEnd = content;
}

$effect(() => {
  if (content === null || !body) return;
  const el = body;
  el.scrollTop = 0;
  noteScroll();
  // A wider panel may show all of it without scrolling.
  const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(noteScroll);
  observer?.observe(el);
  return () => observer?.disconnect();
});
</script>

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
        <!-- svelte-ignore a11y_no_noninteractive_tabindex (a scrolling region must be reachable by keyboard) -->
        <div
          class="acp-perm-body"
          bind:this={body}
          onscroll={noteScroll}
          tabindex="0"
          role="group"
          aria-label="What {agentName} wants to do"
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
          {#if card.fields.length > 0}
            <dl class="acp-perm-fields" data-testid="acp-permission-fields">
              {#each card.fields as field, i (i)}
                <dt>{field.name}</dt>
                <dd>{field.value}</dd>
              {/each}
            </dl>
          {/if}
          {#if card.agentTitle}
            <div class="acp-perm-agent">{agentName} describes this as: {card.agentTitle}</div>
          {/if}
        </div>
        {#if card.blocked}
          <div class="acp-perm-note" data-testid="acp-permission-blocked">
            {blockedText(card.blocked, agentName)}
          </div>
        {:else if readToEnd !== content}
          <div class="acp-perm-note">Scroll to the end to allow this.</div>
        {/if}
        <div class="acp-perm-actions">
          {#if allow}
            <button
              type="button"
              class="acp-perm-btn acp-perm-btn-allow"
              data-testid="acp-permission-btn-allow"
              disabled={!mayAllow}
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
    max-height: 45%;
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
  .acp-perm-body {
    display: flex;
    flex-direction: column;
    gap: var(--tandem-space-1);
    min-height: 0;
    overflow-y: auto;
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
  .acp-perm-fields dt {
    margin-top: var(--tandem-space-1);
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
