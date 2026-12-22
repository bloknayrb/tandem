/**
 * What is waiting for one session: the poll's own answer, asked without
 * polling. A wake costs the user a paid Codex turn, so it is sent only for work
 * that session's next `tandem_checkInbox` would hand it.
 *
 * It goes through `inboxOwnership.begin`, the scope a real poll starts from, so
 * the two cannot disagree on whose a document or a message is. Reading a scope
 * claims nothing and marks nothing.
 *
 * An item stays waiting after a poll handed it out, until a later poll says it
 * arrived. So each is named, and the waker leaves out what the session has
 * already been handed.
 */

import { documentWaitingInput, ownershipChatSide } from "../mcp/awareness.js";
import { getOpenDocs } from "../mcp/document-service.js";
import { documentWaitingKeys } from "../mcp/inbox-selection.js";
import { inboxOwnership } from "../sessions/ownership.js";

export interface WaitingItem {
  /** Names the item and its version. */
  readonly key: string;
  /** The document whose comments it is among. Absent for chat. */
  readonly documentId?: string;
  /**
   * Set when nobody owns it yet: what the session that takes it takes with it.
   * One session is enough for each.
   */
  readonly unowned?: string;
}

/** Total: a document that cannot be read holds nothing waiting. */
function keysOn(documentId: string): string[] {
  try {
    const input = documentWaitingInput(documentId);
    return input === null ? [] : documentWaitingKeys(input);
  } catch {
    return [];
  }
}

/**
 * `documents` is false while only chat may reach an AI (Solo, or a mode that
 * is not known). While ownership is off there is no telling whose the work is,
 * so nothing is reported.
 */
export function workWaitingFor(ownerId: string, documents: boolean): WaitingItem[] {
  const open = [...getOpenDocs().keys()];
  const scope = inboxOwnership.begin({ ownerId }, open, performance.now());
  if (!scope.scoped) return [];

  const items: WaitingItem[] = [];
  for (const documentId of documents ? open : []) {
    const standing = scope.scopeOf(documentId);
    if (standing !== "holds" && standing !== "may-claim") continue;
    const unowned = standing === "holds" ? {} : { unowned: `document:${documentId}` };
    for (const key of keysOn(documentId)) items.push({ key, documentId, ...unowned });
  }
  for (const id of ownershipChatSide.owedToFreshReader()) {
    const documentId = ownershipChatSide.message(id)?.documentId;
    const standing = scope.chatScopeOf(id, documentId);
    const key = `chat:${id}`;
    if (standing === "owns") items.push({ key });
    else if (standing === "take") items.push({ key, unowned: key });
    else if (standing === "claim") items.push({ key, unowned: `document:${documentId}` });
  }
  return items;
}
