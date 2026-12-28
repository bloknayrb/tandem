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

import { ownershipChatSide } from "../inbox/chat-settle.js";
import { documentWaitingInput } from "../inbox/waiting.js";
import { getOpenDocs } from "../mcp/document-service.js";
import { documentWaitingKeys } from "../mcp/inbox-selection.js";
import type { InboxDocumentScope } from "../ownership/decision-types.js";
import { inboxOwnership } from "../ownership/gates.js";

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

export interface Waiting {
  readonly items: WaitingItem[];
  /**
   * Whether an item that is not in `items` is really no longer waiting for this
   * session. False when its document is closed or could not be read just now:
   * it may be back at the next look, and is then no news.
   */
  settled(item: WaitingItem): boolean;
}

export const NOTHING_KNOWN: Waiting = { items: [], settled: () => false };

/** What waits on a document for a session that stands so. Null when that cannot be read. */
function keysFor(documentId: string, standing: InboxDocumentScope): string[] | null {
  if (standing === "unread") return null;
  if (standing !== "holds" && standing !== "may-claim") return [];
  try {
    const input = documentWaitingInput(documentId);
    return input === null ? null : documentWaitingKeys(input);
  } catch {
    return null;
  }
}

/**
 * `documents` is false while only chat may reach an AI (Solo, or a mode that
 * is not known). While ownership is off there is no telling whose the work is,
 * so nothing is reported.
 */
export function workWaitingFor(ownerId: string, documents: boolean): Waiting {
  const open = [...getOpenDocs().keys()];
  const scope = inboxOwnership.begin({ ownerId }, open, performance.now());
  if (!scope.scoped) return NOTHING_KNOWN;

  const items: WaitingItem[] = [];
  const read = new Set<string>();
  const unreadChat = new Set<string>();
  for (const documentId of documents ? open : []) {
    const standing = scope.scopeOf(documentId);
    const keys = keysFor(documentId, standing);
    if (keys === null) continue;
    read.add(documentId);
    const unowned = standing === "holds" ? {} : { unowned: `document:${documentId}` };
    for (const key of keys) items.push({ key, documentId, ...unowned });
  }
  for (const id of ownershipChatSide.owedToFreshReader()) {
    const documentId = ownershipChatSide.message(id)?.documentId;
    const standing = scope.chatScopeOf(id, documentId);
    const key = `chat:${id}`;
    if (standing === "owns") items.push({ key });
    else if (standing === "take") items.push({ key, unowned: key });
    else if (standing === "claim") items.push({ key, unowned: `document:${documentId}` });
    else if (documentId !== undefined && scope.scopeOf(documentId) === "unread") {
      unreadChat.add(key);
    }
  }
  return {
    items,
    settled: ({ key, documentId }) =>
      documentId === undefined ? !unreadChat.has(key) : read.has(documentId),
  };
}
