import { acpEnabled } from "./acp-flag.js";

/**
 * Server-only ACP chat ledger (ADR-060).
 *
 * Records user chat message IDs claimed by the managed ACP agent so:
 * 1. Claude's inbox/push never double-answers a chat row handled by OpenCode ACP.
 * 2. OpenCode's own `tandem_checkInbox` never self-echoes the prompt it is
 *    already answering via ACP `session/prompt`.
 *
 * Bounded in memory (`MAX_ACP_CLAIMED_IDS`) with FIFO eviction.
 */

const MAX_ACP_CLAIMED_IDS = 1_000;
const claimedChatIds = new Set<string>();

/** Record a user chat row ID as claimed/handled by the ACP agent. */
export function markChatClaimedByAcp(messageId: string): void {
  if (!acpEnabled() || !messageId) return;
  claimedChatIds.delete(messageId);
  claimedChatIds.add(messageId);
  while (claimedChatIds.size > MAX_ACP_CLAIMED_IDS) {
    const oldest = claimedChatIds.values().next().value;
    if (oldest !== undefined) claimedChatIds.delete(oldest);
    else break;
  }
}

/** True iff `messageId` was claimed/handled by the managed ACP agent. */
export function isChatClaimedByAcp(messageId: string): boolean {
  return acpEnabled() && claimedChatIds.has(messageId);
}

/** Remove cleared chat IDs (e.g. Clear Chat). */
export function forgetAcpClaimedChatIds(ids: Iterable<string>): void {
  for (const id of ids) claimedChatIds.delete(id);
}

/** Test-only reset. */
export function resetAcpPeriodForTests(): void {
  claimedChatIds.clear();
}
