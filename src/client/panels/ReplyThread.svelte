<script lang="ts">
import { untrack } from "svelte";
import type { Annotation, AnnotationReply } from "../../shared/types";
import { getVisibleReplies } from "../annotations/replies";
import { AI_OFF_TITLE } from "../utils/license-ui";
import { isFileComment } from "./annotation-context-menu";
import CommentThread from "./CommentThread.svelte";
import { discloseUnfold } from "./cardMotion";
import { TEXTAREA_STYLE } from "./panel-styles";
import { getThreadAnswersContext } from "./thread-answers-context";

interface Props {
  annotation: Annotation;
  replies: AnnotationReply[];
  isPending: boolean;
  isEditing: boolean;
  onReply?: (id: string, text: string) => Promise<boolean>;
  /** App reduce-motion setting; threaded from AnnotationCard (#798 A13). */
  reduceMotion?: boolean;
  /**
   * #999: monotonic nonce from the native context menu's Reply… item (via
   * AnnotationCard). A bump opens the composer; the mount value is ignored.
   */
  openNonce?: number;
  /**
   * #1626: accept the replacement a reply proposes over the parent's range.
   * Absent ⇒ the card offers no accept affordance (the resolved list, and any
   * non-comment card). Present, each reply is still gated in CommentThread.
   */
  onAcceptReplySuggestion?: (annotationId: string, replyId: string) => void;
  /** #1632: the parent's target text is gone. Forwarded to CommentThread. */
  targetLost?: boolean;
  /**
   * The licence refuses the AI (#1521). A reply to a COMMENT is an AI write, so
   * it is blocked; a reply inside the user's own note thread (#1000) is not.
   * Required, with no default, so a mount that forgets it fails to compile
   * rather than fail open.
   */
  aiDisabled: boolean;
}

let {
  annotation,
  replies,
  isPending,
  isEditing,
  onReply,
  reduceMotion = false,
  openNonce = 0,
  onAcceptReplySuggestion,
  targetLost = false,
  aiDisabled,
}: Props = $props();

// Single client-display fan-out point. Notes show their (private) reply
// threads to the owning user (#1000); highlights never show replies. This is
// NOT the Claude privacy boundary — that is enforced server-side (the channel
// observer + `channelVisibleReplies` on the MCP read paths), so a note's
// private replies never reach Claude regardless of what is displayed here.
const visibleReplies = $derived(getVisibleReplies(annotation, replies));
const annotationId = $derived(annotation.id);

// A13 (#798): the existing replies are a collapse-by-default disclosure (was an
// always-visible inline thread). Replaces the former portaled "Expand thread"
// overlay as the reply reader (Bryan decision 2026-06-01). Local view state
// only — never persisted, never read by Claude.
// #1626: a thread holding a replacement proposal opens itself, because a
// proposal the user cannot see is a proposal they cannot accept.
//
// **A LATCHED `$effect`, not a mount-time `untrack` seed.** The seed shipped
// first and covered only the fresh-mount case — page load, filter change. The
// live path is the other one: SidePanel's `{#each filteredData.pending as ann
// (ann.id)}` is KEYED, so when the Y.Map observer rebuilds `repliesMap` an
// already-rendered card is UPDATED, never remounted. A suggestion arriving at a
// card the user is looking at therefore never ran the initializer, `open`
// stayed false, and the proposal plus its Accept button rendered nowhere — the
// exact condition the seed was added to prevent.
//
// The latch is what makes the effect safe: a bare one would re-open a thread
// the user just closed on every reply-list re-render. `seeded` is a plain
// `let`, not `$state`, so writing it inside the effect creates no reactive
// dependency and no loop, and it is set BEFORE the write so the auto-open
// happens exactly once per component instance.
let open = $state(false);
let seeded = false;
$effect(() => {
  const proposed =
    annotation.type === "comment" &&
    getVisibleReplies(annotation, replies).some((r) => r.suggestedText !== undefined);
  if (!proposed || seeded) return;
  seeded = true;
  open = true;
});

// #2360: a Claude answer in the user's own thread. `unseenIds` are the card's
// answers no window has shown yet (oldest first), from App's `ThreadAnswers`
// via context; without the context there are none and nothing below runs.
const threadAnswers = getThreadAnswersContext();
const unseenIds = $derived.by(() => {
  const documentId = threadAnswers?.activeDocumentId;
  return threadAnswers && documentId
    ? threadAnswers.unseenAnswerIds(documentId, annotation.id)
    : [];
});
// A string, so effects keyed on it skip re-runs when the list is merely
// rebuilt with the same newest answer.
const newestUnseen = $derived(unseenIds.at(-1));

// Opens for a new answer: on arrival at a mounted card, and on mount when an
// unseen one is already waiting (it arrived while another document was
// active). Never for an answer already shown, and a thread the user closes
// stays closed until a NEWER answer arrives. `autoOpenedFor` is a plain `let`
// for the same reason as `seeded` above.
let autoOpenedFor: string | null = null;
$effect(() => {
  const newest = newestUnseen;
  if (newest === undefined || newest === autoOpenedFor) return;
  autoOpenedFor = newest;
  open = true;
});

// Seen = shown expanded: the newest unseen answer's element is on screen
// (any part of it — a tall answer can never reach a ratio threshold) while
// the thread is open. An IntersectionObserver reports nothing for a panel
// that is `display:none` (SidePanel stays mounted behind a CSS toggle) or
// clipped off screen. Where there is no IntersectionObserver the open thread
// counts as shown.
let repliesEl: HTMLDivElement | null = $state(null);
let inView = $state(false);
$effect(() => {
  const el = repliesEl;
  const newest = newestUnseen;
  if (!open || !el || newest === undefined) {
    inView = false;
    return;
  }
  if (typeof IntersectionObserver === "undefined") {
    inView = true;
    return;
  }
  // A new target starts unseen: the observer's first report is async, and a
  // stale `true` from the previous answer would let the markSeen effect below
  // mark this one before anyone knows whether it is on screen.
  inView = false;
  const target =
    Array.from(el.querySelectorAll<HTMLElement>(".ct-reply")).find(
      (node) => node.dataset.testid === `reply-${newest}`,
    ) ?? el;
  const observer = new IntersectionObserver((entries) => {
    inView = entries.some((entry) => entry.isIntersecting);
  });
  observer.observe(target);
  return () => observer.disconnect();
});
$effect(() => {
  const documentId = threadAnswers?.activeDocumentId;
  if (!threadAnswers || !documentId || !open || !inView || unseenIds.length === 0) return;
  threadAnswers.markSeen(documentId, unseenIds);
});

function acknowledgeByToggle(): void {
  // A deliberate click on the toggle is attention, so the answers count as
  // seen even when the thread is being closed — otherwise a thread closed
  // unseen would re-open on every remount. `markSeen` still requires the
  // window to be active.
  const documentId = threadAnswers?.activeDocumentId;
  if (threadAnswers && documentId && unseenIds.length > 0) {
    threadAnswers.markSeen(documentId, unseenIds);
  }
}

let isReplying = $state(false);
let replyText = $state("");
let isSendingReply = $state(false);
let replyTextareaEl: HTMLTextAreaElement | null = $state(null);

const hasText = $derived(Boolean(replyText.trim()));
// #1521. Never used to reset `isReplying` / `replyText` from an effect: a draft
// open at the licence flip is kept until the licence returns or the user cancels.
const replyBlocked = $derived(aiDisabled && annotation.type !== "note");

$effect(() => {
  if (isReplying) replyTextareaEl?.focus();
});

// #999: open the composer when the context-menu Reply… nonce bumps. Seeded from
// the mount value via untrack so it never auto-opens on mount; the existing
// focus effect above follows once isReplying flips true. A stale request while
// the composer can't render (resolved card / mid-edit) is a harmless no-op — the
// `{#if isPending && onReply && !isEditing}` guard simply won't mount it.
let lastOpenNonce = untrack(() => openNonce);
$effect(() => {
  if (openNonce === lastOpenNonce) return;
  // Consume the nonce BEFORE bailing on a refusal (#1521): an unconsumed bump
  // would pop the composer open the moment the licence returns.
  lastOpenNonce = openNonce;
  if (replyBlocked) return;
  isReplying = true;
});

function handleReplyKeyDown(e: KeyboardEvent) {
  if (e.key === "Escape") {
    e.stopPropagation();
    isReplying = false;
    replyText = "";
  }
}

async function handleSendReply() {
  // A composer open at the licence flip: the server's reply route has no
  // licence check, so this is the guard (#1521). The draft stays.
  if (replyBlocked) return;
  const trimmed = replyText.trim();
  if (!trimmed || isSendingReply) return;
  isSendingReply = true;
  try {
    const ok = await onReply?.(annotationId, trimmed);
    if (ok !== false) {
      replyText = "";
      isReplying = false;
    }
  } finally {
    isSendingReply = false;
  }
}
</script>

<!-- `art-root` is the density-collapse hook: the card dispatcher hides the
     whole reply region in clamped/stub via `:global(.art-root)`. Plain block
     wrapper, so full-density vertical flow is unchanged. -->
<div class="art-root">
  {#if visibleReplies.length > 0}
    <!-- A13 disclosure toggle: chevron rotates, replies unfold + cascade. -->
    <button
      type="button"
      data-testid="reply-toggle-{annotationId}"
      class="art-toggle"
      class:open
      aria-expanded={open}
      onclick={(e) => {
        e.stopPropagation();
        acknowledgeByToggle();
        open = !open;
      }}
    >
      <span class="art-arrow" aria-hidden="true">›</span>
      {visibleReplies.length === 1 ? "1 reply" : `${visibleReplies.length} replies`}
      {#if unseenIds.length > 0}
        <!-- #2360: text, not a colour dot, so screen readers and forced
             colours both get it. -->
        <span class="art-new" data-testid="reply-unseen-{annotationId}">· {unseenIds.length} new</span>
      {/if}
    </button>
    <!-- Nesting the replies block inside the outer guard means `transition:discloseUnfold`
         only fires when `open` changes (user gesture), not when `visibleReplies.length`
         changes (data update). Without this structure, deleting the last reply while the
         disclosure is open would trigger an uninvited closing animation. -->
    {#if open}
      <div class="art-replies" bind:this={repliesEl} transition:discloseUnfold={{ reduceMotion }}>
        <CommentThread
          replies={visibleReplies}
          {annotation}
          {isPending}
          {onAcceptReplySuggestion}
          {targetLost}
        />
      </div>
    {/if}
  {/if}

  {#if isPending && onReply && !isEditing}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div class={isReplying ? "art-composer" : "art-reply"} style="margin-top: 6px;" onclick={(e) => e.stopPropagation()} onkeydown={(e) => e.stopPropagation()}>
      {#if isReplying}
        <div>
          <textarea
            bind:this={replyTextareaEl}
            data-testid="reply-input-{annotationId}"
            value={replyText}
            oninput={(e) => (replyText = (e.target as HTMLTextAreaElement).value)}
            onkeydown={handleReplyKeyDown}
            placeholder="Write a reply..."
            style={TEXTAREA_STYLE}
          ></textarea>
          {#if isFileComment(annotation)}
            <p style="margin: 2px 0; font-size: var(--tandem-text-xs); color: var(--tandem-fg-subtle);">
              Claude doesn't see this here. It goes into the file only if you put your comments in it.
            </p>
          {/if}
          <div class="card-form-keys" style="display: flex; gap: 2px; margin-top: 2px;">
            <button
              data-testid="reply-send-btn-{annotationId}"
              onclick={handleSendReply}
              disabled={!hasText || isSendingReply || replyBlocked}
              style="padding: 2px 8px; font-size: var(--tandem-text-xs); border: 1px solid var(--tandem-border-strong); border-radius: var(--tandem-r-1); background: {hasText
                ? 'var(--tandem-accent-bg)'
                : 'var(--tandem-surface-muted)'}; color: {hasText
                ? 'var(--tandem-accent-fg-strong)'
                : 'var(--tandem-fg-subtle)'}; cursor: {hasText ? 'pointer' : 'default'};"
            >
              Send
            </button>
            <button
              data-testid="reply-cancel-btn-{annotationId}"
              onclick={() => {
                isReplying = false;
                replyText = "";
              }}
              style="padding: 2px 8px; font-size: var(--tandem-text-xs); border: 1px solid var(--tandem-border-strong); border-radius: var(--tandem-r-1); background: var(--tandem-surface); color: var(--tandem-fg-muted); cursor: pointer;"
            >
              Cancel
            </button>
          </div>
        </div>
      {:else}
        <!-- Count lives on the disclosure toggle above for all annotation types. -->
        <button
          data-testid="reply-btn-{annotationId}"
          disabled={replyBlocked}
          title={replyBlocked ? AI_OFF_TITLE : undefined}
          onclick={() => {
            if (!replyBlocked) isReplying = true;
          }}
          style="padding: 1px 4px; font-size: var(--tandem-text-xs); border: none; background: none; color: var(--tandem-fg-subtle); cursor: pointer;"
        >
          Reply
        </button>
      {/if}
    </div>
  {/if}
</div>

<style>
  /* Layout-transparent in full density (no box) so the reply region keeps its
     exact vertical flow; the dispatcher's clamped/stub `display:none` override
     wins on specificity. */
  .art-root {
    display: contents;
  }

  /* A13 disclosure toggle + rotating chevron (#798). */
  .art-toggle {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    margin-top: 6px;
    padding: 1px 4px;
    background: none;
    border: none;
    cursor: pointer;
    font-size: var(--tandem-text-xs);
    color: var(--tandem-fg-subtle);
  }
  .art-toggle:hover {
    color: var(--tandem-fg-muted);
  }
  .art-new {
    color: var(--tandem-accent-fg-strong);
    font-weight: 600;
  }
  .art-arrow {
    display: inline-block;
    transition: transform 220ms var(--tandem-ease-out);
  }
  .art-toggle.open .art-arrow {
    transform: rotate(90deg);
  }

  /* Per-reply cascade — fires on mount (the `{#if open}` block remounts
     CommentThread on every expand, so the @keyframes re-fires each time).
     Scoped under the local `.art-replies`, which exists only here, so the
     :global(.ct-reply) target can't leak to another surface. Stagger caps at
     the 4th reply so a long thread doesn't cascade for seconds. */
  .art-replies :global(.ct-reply) {
    animation: art-reply-cascade 220ms var(--tandem-ease-out) both;
  }
  .art-replies :global(.ct-reply:nth-child(2)) {
    animation-delay: 120ms;
  }
  .art-replies :global(.ct-reply:nth-child(3)) {
    animation-delay: 240ms;
  }
  .art-replies :global(.ct-reply:nth-child(n + 4)) {
    animation-delay: 360ms;
  }
  @keyframes art-reply-cascade {
    from {
      opacity: 0;
      transform: translateY(-4px);
    }
  }

  /* Dual reduced-motion guard. The arrow is a local element (media query +
     :global body-class ancestor); the cascade targets a child-component element
     so its body-class guard is a fully-global selector (a scoped `body.…` would
     be hashed and silently fail — the A9/A5 bite). `discloseUnfold` honors
     reduce-motion on the JS side (returns {duration:0}). End states stay intact
     under reduce-motion — the thread still shows when open, just instantly. */
  @media (prefers-reduced-motion: reduce) {
    .art-arrow {
      transition: none;
    }
    .art-replies :global(.ct-reply) {
      animation: none;
    }
  }
  :global(body.tandem-reduce-motion) .art-arrow {
    transition: none;
  }
  :global(body.tandem-reduce-motion .art-replies .ct-reply) {
    animation: none;
  }
</style>
