<script lang="ts">
import { cutQuote } from "../../shared/snapshot";
import type { CapturedAnchor } from "../../shared/types";

/** What the message being written will quote, above the composer. */
const {
  quote,
  fileName,
  onRemove,
}: {
  quote: CapturedAnchor;
  /** The document it is from, when another one is on screen. */
  fileName: string | null;
  onRemove: () => void;
} = $props();

/** The closing "..." included. */
const PREVIEW_CHARS = 43;
const REMOVE_LABEL = "Remove quote from message";
</script>

<div class="chat-quote" data-testid="chat-quote">
  <span>
    with selection{fileName ? ` from ${fileName}` : ""}: &ldquo;{cutQuote(
      quote.textSnapshot,
      PREVIEW_CHARS,
    )}&rdquo;
  </span>
  <button
    type="button"
    onclick={onRemove}
    aria-label={REMOVE_LABEL}
    title={REMOVE_LABEL}
    data-testid="chat-quote-remove">×</button
  >
</div>

<style>
  .chat-quote {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: var(--tandem-space-1) var(--tandem-space-3);
    background: var(--tandem-accent-bg);
    border-top: 1px solid var(--tandem-accent-border);
    font-size: 11px;
    color: var(--tandem-accent-fg-strong);
  }
  .chat-quote button {
    background: none;
    border: none;
    cursor: pointer;
    color: var(--tandem-fg-muted);
    font-size: 14px;
  }
</style>
