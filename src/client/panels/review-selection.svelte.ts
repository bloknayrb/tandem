import { untrack } from "svelte";
import type { Annotation } from "../../shared/types";

/**
 * Select mode in the Annotations panel (#989): the user picks several pending
 * cards and accepts or dismisses just those. `selectable` is the live list the
 * mode offers, already filtered, so a card that is hidden or resolved is neither
 * counted nor acted on.
 *
 * What callers read is derived from that list, never the raw picks: user effects
 * flush after render effects, so the pruning below alone would leave one frame
 * with a stale count (the #1444 shape).
 */
export function createReviewSelection(selectable: () => readonly Annotation[]) {
  let requested = $state(false);
  let picks = $state<ReadonlySet<string>>(new Set());

  const active = $derived(requested && selectable().length > 0);
  const selected = $derived(active ? selectable().filter((a) => picks.has(a.id)) : []);
  const selectionKey = $derived(
    selected
      .map((a) => a.id)
      .sort()
      .join(" "),
  );

  function stop(): void {
    requested = false;
    picks = new Set();
  }

  // Forget what left the list, so a card that comes back (an Undo, a filter
  // cleared) is not picked again without the user.
  $effect(() => {
    const offered = new Set(selectable().map((a) => a.id));
    untrack(() => {
      if (offered.size === 0) {
        if (requested) stop();
        return;
      }
      const kept = [...picks].filter((id) => offered.has(id));
      if (kept.length !== picks.size) picks = new Set(kept);
    });
  });

  return {
    /** Select mode is on and there is something to pick. */
    get active() {
      return active;
    },
    get selected(): readonly Annotation[] {
      return selected;
    },
    /** Changes exactly when the set of picked cards does. */
    get selectionKey() {
      return selectionKey;
    },
    get selectableCount() {
      return selectable().length;
    },
    /** Does this card get a checkbox now? */
    offers(id: string): boolean {
      return active && selectable().some((a) => a.id === id);
    },
    has(id: string): boolean {
      return active && picks.has(id);
    },
    start(): void {
      picks = new Set();
      requested = true;
    },
    stop,
    toggle(id: string): void {
      const next = new Set(picks);
      if (!next.delete(id)) next.add(id);
      picks = next;
    },
    /** All, or none if all are picked already. */
    toggleAll(): void {
      const all = selected.length === selectable().length;
      picks = new Set(all ? [] : selectable().map((a) => a.id));
    },
  };
}

export type ReviewSelection = ReturnType<typeof createReviewSelection>;
