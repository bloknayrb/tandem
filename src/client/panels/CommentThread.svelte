<script lang="ts">
import { isSnapshotTruncated } from "../../shared/snapshot";
import type { Annotation, AnnotationReply } from "../../shared/types";
import { createAgentLabel } from "../hooks/useAgentLabel.svelte";
import { agentTintColor } from "../utils/agent-color";
import { agentBylineLabel } from "../utils/agentLabel";
import { type DiffSegment, diffWords } from "../utils/word-diff";
import AnnotationBody from "./AnnotationBody.svelte";
import { formatRelativeTime } from "./annotation-card-helpers";
import {
  acceptBlockedReason,
  canAcceptReplySuggestion,
  isUnverifiableTarget,
} from "./annotation-context-menu";
import { replySuggestionView, setReplySuggestionDiff } from "./reply-suggestion-view.svelte";
import WordDiff from "./WordDiff.svelte";

interface Props {
  replies: AnnotationReply[];
  /**
   * The parent. #1626 needs it for two things: the `type === "comment"` gate on
   * the suggestion box, and the id the accept callback takes (a reply's
   * proposal is over the PARENT's range).
   */
  annotation: Annotation;
  isPending: boolean;
  /**
   * Presence is the PANEL's half of the gate (it passes this for comment
   * cards); each reply's button also needs `canAcceptReplySuggestion` (#2360),
   * which only this component can ask because only it sees the reply — a
   * user's own reply carrying `suggestedText` gets no button.
   */
  onAcceptReplySuggestion?: (annotationId: string, replyId: string) => void;
  /**
   * #1632: the PARENT's target text is gone. A reply's proposal rewrites the
   * parent's range against the parent's snapshot, so it is refused whether or
   * not the parent carries a suggestion of its own.
   */
  targetLost?: boolean;
}

let {
  replies,
  annotation,
  isPending,
  onAcceptReplySuggestion,
  targetLost = false,
}: Props = $props();

const agentLabel = createAgentLabel();
// Per-instance: the same record's thread can be mounted in the side panel and
// a margin column at once, and an `id` keyed on the record alone would collide.
const uid = $props.id();
// A parent carrying its own `suggestedText` already shows the reason under its
// disabled Accept (`AnnotationCardActions`). A reply-only proposal has no such
// line — the parent's Accept is a live status change — so the reason is shown
// here, once per thread (under the first proposal; every disabled button points
// at it), or a disabled button's `title` is all there is (never announced: a
// disabled button cannot take focus).
//
// #2360: a user comment with no usable snapshot is blocked from the record
// alone, so the button is disabled even when the document scan has no verdict
// (no editor, a tab switch caught half-way) — a live button there would end in
// the "text has changed" toast, which is the wrong diagnosis.
const blocked = $derived(targetLost || isUnverifiableTarget(annotation));
const blockedReason = $derived(acceptBlockedReason(annotation));
const showBlockedReason = $derived(blocked && annotation.suggestedText === undefined);
const acceptable = (reply: AnnotationReply) =>
  isPending && onAcceptReplySuggestion !== undefined && canAcceptReplySuggestion(annotation, reply);
const firstProposalId = $derived(replies.find(acceptable)?.id);
const blockedReasonId = `${uid}-accept-blocked`;

/**
 * #2062: the proposal compared with the original, or `null` when there is
 * nothing honest to show: no original, a cut-off one (every word past the cut
 * would read as added), one too large to diff, or no difference. Reply records
 * arrive unsanitized over a Y.Map, hence the type checks: `diffWords` throws on
 * a non-string, which would take the whole thread down.
 */
function changesFor(reply: AnnotationReply): DiffSegment[] | null {
  const original = annotation.textSnapshot;
  if (typeof original !== "string" || original === "") return null;
  if (typeof reply.suggestedText !== "string" || isSnapshotTruncated(annotation)) return null;
  const segments = diffWords(original, reply.suggestedText);
  return segments?.some((s) => s.type !== "equal") ? segments : null;
}
</script>

{#if replies.length > 0}
  <div class="ct-root" data-testid="comment-thread">
    {#each replies as reply (reply.id)}
      {@const kind =
        reply.author === "claude" ? "claude" : reply.author === "import" ? "import" : "user"}
      <!-- #1123 M4: per-agent color override, applied ONLY when a local-model
           reply carries an agentIdentity. Absent (dark / real-Claude) ⇒ no inline
           style ⇒ the CSS class's --tandem-author-claude renders unchanged. -->
      {@const agentTint = agentTintColor(reply.agentIdentity)}
      <div class="ct-reply" data-testid="reply-{reply.id}">
        <div class="ct-reply-head">
          <span
            class="ct-author"
            class:is-claude={kind === "claude"}
            class:is-import={kind === "import"}
            class:is-user={kind === "user"}
            style={kind === "claude" && agentTint ? `color: ${agentTint};` : undefined}
          >
            {#if kind === "claude"}
              <span
                class="ct-author-dot ct-author-dot--claude"
                style={agentTint ? `background: ${agentTint};` : undefined}
                aria-hidden="true"
              ></span>
              <!-- #1123: a reply the local model wrote names it (its stamped
                   agentIdentity; "Local model" when it has no usable name),
                   matching the card + chat surfaces; every other agent reply
                   takes the label for Claude-side work. Dark builds never
                   write agentIdentity. -->
              {agentBylineLabel(reply.agentIdentity, agentLabel.family, reply.clientAttribution)}
            {:else if kind === "import"}
              <span data-testid="reply-import-byline-{reply.id}">
                {reply.importAuthor ?? "Imported"}
              </span>
            {:else}
              <span class="ct-author-dot ct-author-dot--user" aria-hidden="true"></span>
              You
            {/if}
          </span>
          <span class="ct-time">
            {#if reply.editedAt}
              <span class="ct-edited">(edited)</span>
            {/if}
            {formatRelativeTime(reply.timestamp)}
          </span>
        </div>
        <div class="ct-body"><AnnotationBody text={reply.text} author={reply.author} /></div>
        <!--
          #1626: a reply may carry a refined replacement proposal over the
          PARENT's range. Gated on `type === "comment"` in ADDITION to the field
          being present: `getVisibleReplies` empties only highlights, so this
          component is the shared renderer for NOTE threads too. No reply written
          through today's guarded seam can be a note's, but reply records arrive
          over a Y.Map any connected client can write — without the gate a future
          writer would surface an Accept button inside a private note thread.
        -->
        {#if annotation.type === "comment" && reply.suggestedText !== undefined}
          {@const changes = changesFor(reply)}
          {@const showChanges = changes !== null && replySuggestionView.diff}
          <div
            class="ct-suggestion"
            class:is-diff={showChanges}
            data-testid="reply-suggestion-{reply.id}"
          >{#if changes && showChanges}<WordDiff segments={changes} />{:else}{reply.suggestedText}{/if}</div>
          {#if changes}
            <!-- One button for both states, so focus survives the switch. -->
            <button
              type="button"
              class="ct-view"
              data-testid="reply-suggestion-view-{reply.id}"
              title={showChanges ? undefined : "Compare with the original text"}
              onclick={(e) => {
                e.stopPropagation();
                setReplySuggestionDiff(!showChanges);
              }}
            >
              {showChanges ? "Show proposed text" : "Show changes"}
            </button>
          {/if}
          {#if acceptable(reply)}
            <button
              type="button"
              class="ct-accept"
              data-testid="accept-reply-btn-{reply.id}"
              disabled={blocked}
              title={blocked ? blockedReason : undefined}
              aria-describedby={showBlockedReason ? blockedReasonId : undefined}
              onclick={(e) => {
                e.stopPropagation();
                if (blocked) return;
                onAcceptReplySuggestion?.(annotation.id, reply.id);
              }}
            >
              Accept replacement
            </button>
            {#if showBlockedReason && reply.id === firstProposalId}
              <div id={blockedReasonId} class="ct-blocked">{blockedReason}</div>
            {/if}
          {/if}
        {/if}
      </div>
    {/each}
  </div>
{/if}

<style>
  /* Reply thread — left-border timeline. Author labels carry the
     --tandem-author-{claude|user} tokens (cluster 3.3 decision #6) so they
     rhyme with the 6px author dot in the card header. The 4px author dot
     before each name reinforces the same visual without crowding the
     11px label. */
  .ct-root {
    margin-top: 6px;
    padding-left: 8px;
    border-left: 2px solid var(--tandem-border);
  }
  .ct-reply {
    padding: 4px 0;
    font-size: 12px;
    line-height: 1.4;
  }
  .ct-reply-head {
    display: flex;
    justify-content: space-between;
    margin-bottom: 2px;
  }
  .ct-author {
    font-weight: 600;
    font-size: 11px;
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  .ct-author.is-claude {
    color: var(--tandem-author-claude);
  }
  .ct-author.is-user {
    color: var(--tandem-author-user);
  }
  /* Imports carry no authorship color/dot — matches AnnotationCardHeader and the
     ImportedCard byline (neutral subtle foreground). #1000. */
  .ct-author.is-import {
    color: var(--tandem-fg-subtle);
  }
  .ct-author-dot {
    width: 4px;
    height: 4px;
    border-radius: var(--tandem-r-circle);
    flex-shrink: 0;
  }
  .ct-author-dot--claude {
    background: var(--tandem-author-claude);
  }
  .ct-author-dot--user {
    background: var(--tandem-author-user);
  }
  .ct-time {
    font-size: 10px;
    color: var(--tandem-fg-subtle);
  }
  .ct-edited {
    font-style: italic;
    margin-right: 4px;
  }
  .ct-body {
    margin: 0;
    color: var(--tandem-fg);
  }
  /* #1626: the proposed replacement, shown as text rather than a word-diff.
     The word-diff is one click away (#2062). Only the coloured words are shared
     with SuggestionCard (`WordDiff`), not its box: a prop-built testid prefix
     there would collapse two snapshot entries into one, a Critical Rule 7
     removal. The parent card shows the original span via AnnotationSnippet. */
  .ct-suggestion {
    margin-top: 4px;
    padding: 4px 8px;
    border-radius: var(--tandem-r-2);
    background: var(--tandem-suggestion-bg);
    border: 1px solid var(--tandem-suggestion-border);
    color: var(--tandem-suggestion-fg-strong);
    white-space: pre-wrap;
  }
  /* Neutral ground for the diff, whose own colours carry the meaning. */
  .ct-suggestion.is-diff {
    background: var(--tandem-surface-muted);
    border-color: var(--tandem-border);
    color: var(--tandem-fg);
  }
  .ct-view {
    display: block;
    margin-top: 2px;
    padding: 1px 0;
    font-size: var(--tandem-text-xs);
    border: none;
    background: none;
    color: var(--tandem-fg-muted);
    text-decoration: underline;
    cursor: pointer;
  }
  .ct-view:hover {
    color: var(--tandem-fg);
  }
  .ct-accept {
    margin-top: 4px;
    padding: 2px 8px;
    font-size: var(--tandem-text-xs);
    border: 1px solid var(--tandem-border-strong);
    border-radius: var(--tandem-r-1);
    background: var(--tandem-accent-bg);
    color: var(--tandem-accent-fg-strong);
    cursor: pointer;
  }
  /* #1632: offered but refused — the parent's target text is gone. Twin of
     `.aca-btn--accept:disabled` in AnnotationCardActions.svelte. */
  .ct-accept:disabled {
    cursor: default;
    background: var(--tandem-surface-muted);
    color: var(--tandem-fg-subtle);
  }
  /* Twin of `.aca-blocked` in AnnotationCardActions.svelte. */
  .ct-blocked {
    margin-top: 4px;
    font-size: var(--tandem-text-xs);
    color: var(--tandem-fg-muted);
  }
</style>
