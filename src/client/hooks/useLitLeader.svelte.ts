import { isHoverPointer } from "../editor/proximity.js";
import { debounce } from "../utils/debounce.js";

/** Long enough that moving the pointer across the page lights nothing. */
export const TEXT_HOVER_DELAY_MS = 120;

export interface LitLeader {
  /** The one annotation whose leader line runs on to its words, or null. */
  readonly id: string | null;
  /** The pointer is on this card, or on none. */
  hoverCard: (id: string | null) => void;
  /** The keyboard is in this card, or in none. */
  focusCard: (id: string | null) => void;
  /** The pointer moved over the text. */
  overText: (e: PointerEvent) => void;
  /** The pointer left the text, or pressed on it. */
  leaveText: () => void;
}

/**
 * Which margin card and its text are being pointed out: the one under the pointer,
 * else the one the keyboard is in, else the annotation in review. Kept apart so
 * that leaving a card falls back to what was lit before it.
 */
export function createLitLeader(opts: {
  /** Whether an annotation has a card on the page. Only then can it be lit. */
  hasCard: (id: string) => boolean;
  getActiveId: () => string | null;
  /** The margin annotation that a mark in the text belongs to, if any. */
  idAt: (mark: Element) => string | null;
}): LitLeader {
  let hovered = $state<string | null>(null);
  let focused = $state<string | null>(null);

  // An id without a card is passed over, not cleared: a card can go while the
  // pointer is on it, and then no event says so.
  const id = $derived(
    [hovered, focused, opts.getActiveId()].find((c) => c !== null && opts.hasCard(c)) ?? null,
  );

  const hoverSoon = debounce((next: string) => {
    hovered = next;
  }, TEXT_HOVER_DELAY_MS);
  function hover(next: string | null): void {
    hoverSoon.cancel();
    hovered = next;
  }

  // Moving the review on, with the keyboard still in the last card, moves the line.
  $effect(() => {
    void opts.getActiveId();
    focused = null;
  });
  $effect(() => hoverSoon.cancel);

  return {
    get id() {
      return id;
    },
    hoverCard: hover,
    focusCard(next) {
      focused = next;
    },
    overText(e) {
      // A held button is a selection being dragged, and a touch leaves no pointer
      // behind to end the hover.
      if (!isHoverPointer(e.pointerType) || e.buttons !== 0) return;
      const onMark = (e.target as Element | null)?.closest?.("[data-annotation-id]");
      const next = onMark ? opts.idAt(onMark) : null;
      if (next === null || next === hovered) hover(next);
      else hoverSoon(next);
    },
    leaveText: () => hover(null),
  };
}
