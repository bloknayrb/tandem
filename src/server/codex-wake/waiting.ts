/**
 * What is waiting for one session: the poll's own answer, asked without
 * polling. A wake costs the user a paid Codex turn, so it is sent only for work
 * that session's next `tandem_checkInbox` would hand it.
 *
 * It goes through `inboxOwnership.begin`, the scope a real poll starts from, so
 * the two cannot disagree on whose a document or a message is. Reading a scope
 * claims nothing and marks nothing.
 */

import { documentWaiting, ownershipChatSide } from "../mcp/awareness.js";
import { getOpenDocs } from "../mcp/document-service.js";
import { inboxOwnership } from "../sessions/ownership.js";

export interface WaitingWork {
  /** Something it already owns is waiting. */
  readonly held: boolean;
  /** What is waiting that nobody owns and it may take. One session is enough for each. */
  readonly claimable: readonly string[];
}

export const NOTHING_WAITING: WaitingWork = Object.freeze({ held: false, claimable: [] });

/**
 * `documents` is false while only chat may reach an AI (Solo, or a mode that
 * is not known). While ownership is off there is no telling whose the work is,
 * so nothing is reported.
 */
export function workWaitingFor(ownerId: string, documents: boolean): WaitingWork {
  const open = [...getOpenDocs().keys()];
  const scope = inboxOwnership.begin({ ownerId }, open, performance.now());
  if (!scope.scoped) return NOTHING_WAITING;

  let held = false;
  const claimable = new Set<string>();
  for (const documentId of documents ? open : []) {
    const standing = scope.scopeOf(documentId);
    if (standing !== "holds" && standing !== "may-claim") continue;
    if (!documentWaiting(documentId)) continue;
    if (standing === "holds") held = true;
    else claimable.add(`document:${documentId}`);
  }
  for (const key of ownershipChatSide.owedToFreshReader()) {
    const documentId = ownershipChatSide.message(key)?.documentId;
    const standing = scope.chatScopeOf(key, documentId);
    if (standing === "owns") held = true;
    else if (standing === "take") claimable.add(`chat:${key}`);
    else if (standing === "claim") claimable.add(`document:${documentId}`);
  }
  return { held, claimable: [...claimable] };
}
