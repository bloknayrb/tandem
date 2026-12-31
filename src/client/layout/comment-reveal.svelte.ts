import { untrack } from "svelte";
import type { Annotation } from "../../shared/types";
import {
  type CommentAnswerItem,
  PENDING_REVEAL_MS,
  type PendingReveal,
  resolvePendingReveal,
  startCommentReveal,
} from "../notifications/comment-attention";

/**
 * Showing one comment's card in the Annotations panel, whether the right rail
 * is open or collapsed. Two ways in: a click on a comment-answer notification,
 * and a click on a dot in the narrow-window margin (#928).
 *
 * Every read is a thunk, for the reason given in `rail-content.svelte.ts`.
 */
export interface CommentRevealOptions {
  getActiveDocumentId: () => string | null;
  getOpenDocumentIds: () => string[];
  switchTo: (documentId: string) => void;
  /** The active document's annotations. */
  getAnnotations: () => readonly Annotation[];
  /**
   * Bring the Annotations panel up, over a collapsed rail if need be.
   * `returnFocusTo` is where Escape puts the keyboard when it closes again.
   */
  showAnnotationsRail: (returnFocusTo?: () => HTMLElement | null) => void;
  setActiveAnnotationId: (id: string | null) => void;
  scrollToAnnotation: (ann: Annotation, options?: { focusEditor?: boolean }) => void;
}

/** Asks the Annotations panel to scroll one card into view and focus it. */
export interface CardFocusRequest {
  id: string;
  /** The document it was made in: a request must not outlive a tab switch. */
  documentId: string | null;
  nonce: number;
}

const marginDot = (id: string): HTMLElement | null =>
  document.querySelector(`[data-testid="margin-bubble-${id}"] .tandem-annotation-card`);

export function createCommentReveal(opts: CommentRevealOptions) {
  let pendingReveal = $state<PendingReveal | null>(null);
  let focusRequest = $state.raw<CardFocusRequest | null>(null);
  let dropTimer: ReturnType<typeof setTimeout> | undefined;
  $effect(() => () => clearTimeout(dropTimer));

  /**
   * A notification click: the annotations rail, the answer's document if it is
   * still open, then the card once that document's annotations have arrived —
   * switching tabs repopulates them asynchronously. The target is held here,
   * never sent over IPC.
   */
  function revealAnswer(target: CommentAnswerItem | undefined): void {
    const pending = startCommentReveal(target, {
      isOpen: (id) => opts.getOpenDocumentIds().includes(id),
      switchTo: opts.switchTo,
      showAnnotationsRail: opts.showAnnotationsRail,
    });
    if (!pending) return;
    pendingReveal = pending;
    clearTimeout(dropTimer);
    dropTimer = setTimeout(() => {
      pendingReveal = null;
    }, PENDING_REVEAL_MS);
  }

  $effect(() => {
    const pending = pendingReveal;
    if (!pending) return;
    const annotations = opts.getAnnotations();
    const decision = resolvePendingReveal(pending, {
      activeDocumentId: opts.getActiveDocumentId(),
      openDocumentIds: opts.getOpenDocumentIds(),
      hasAnnotation: (id) => annotations.some((a) => a.id === id),
    });
    if (decision === "wait") return;
    pendingReveal = null;
    if (decision !== "reveal") return;
    untrack(() => {
      const ann = annotations.find((a) => a.id === pending.annotationId);
      if (!ann) return;
      // Selecting a resolved comment would make the review move on to another one.
      opts.setActiveAnnotationId(ann.status === "pending" ? ann.id : null);
      opts.scrollToAnnotation(ann);
    });
  });

  return {
    revealAnswer,
    /**
     * A margin dot was pressed. There is no room to open the card in place, so
     * it opens in the panel and takes the keyboard. The editor must not be
     * focused on the way: Tiptap does that a frame later and would win.
     */
    openFromDot(ann: Annotation): void {
      opts.setActiveAnnotationId(ann.id);
      opts.scrollToAnnotation(ann, { focusEditor: false });
      opts.showAnnotationsRail(() => marginDot(ann.id));
      focusRequest = {
        id: ann.id,
        documentId: opts.getActiveDocumentId(),
        nonce: (focusRequest?.nonce ?? 0) + 1,
      };
    },
    get focusRequest() {
      return focusRequest;
    },
  };
}
