/**
 * The stale-chat clock (#2358 PR 5e): how long the oldest published chat
 * message that reads stale has waited, for the stall banner's readiness
 * (`useAiReadiness`'s `chatStaleMs`).
 *
 * Moved out of `App.svelte` unchanged (tech-debt plan step D3, step 7). Call it
 * once, during component init (it owns an effect), and read `ms` where the
 * value is used; never destructure the result.
 */
import type { PublishedChatMessageOwner } from "../../shared/ownership-published";
import { chatStaleWaitMs } from "../ownership/owner-view";

export interface ChatStaleClock {
  /** The oldest stale message's wait, or null while none is stale. */
  readonly ms: number | null;
}

export function createChatStaleClock(
  chatOwners: () => ReadonlyMap<string, PublishedChatMessageOwner>,
): ChatStaleClock {
  // #2358 PR 5e: stale chat drives the stall banner beside the delivery round
  // (ownership design §10.2; Bryan, 2026-11-24, "Yes, wire it (Recommended)").
  // The clock ticks only while a published message reads stale, so a dark build
  // (no facts) never arms it; `Math.max` with `Date.now()` keeps a stopped tick
  // from under-counting when the facts change.
  let chatStaleNow = $state(Date.now());
  const chatStaleClockNeeded = $derived(chatStaleWaitMs(chatOwners(), 0) !== null);
  $effect(() => {
    if (!chatStaleClockNeeded) return;
    chatStaleNow = Date.now();
    const timer = setInterval(() => {
      chatStaleNow = Date.now();
    }, 30_000);
    return () => clearInterval(timer);
  });
  const chatStaleMs = $derived(chatStaleWaitMs(chatOwners(), Math.max(chatStaleNow, Date.now())));
  return {
    get ms() {
      return chatStaleMs;
    },
  };
}
