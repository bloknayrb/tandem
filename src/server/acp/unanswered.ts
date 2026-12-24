import { documentWaitingInput } from "../mcp/awareness.js";
import { getOpenDocs } from "../mcp/document-service.js";
import { isDocumentWaiting } from "../mcp/inbox-selection.js";
import { getDocOwner, TANDEM_OWNER_ID, unansweredTandemChat } from "../sessions/ownership.js";

/**
 * Whether anything addressed to Tandem's own agent still has no answer,
 * whether or not the agent has read it. The waiting decision asks about unread
 * work; this asks, at the end of a turn, whether the user got anything back.
 */
export function tandemWorkUnanswered(): boolean {
  if (unansweredTandemChat().length > 0) return true;
  return [...getOpenDocs().keys()].some((documentId) => {
    if (getDocOwner(documentId)?.ownerId !== TANDEM_OWNER_ID) return false;
    const input = documentWaitingInput(documentId);
    return input !== null && isDocumentWaiting({ ...input, handedAtOrAbove: () => false });
  });
}
