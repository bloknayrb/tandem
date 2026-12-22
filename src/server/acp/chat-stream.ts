import * as Y from "yjs";

import { CTRL_ROOM, Y_MAP_CHAT, Y_MAP_CHAT_STREAM } from "../../shared/constants.js";
import { withMcp } from "../../shared/origins.js";
import type { ChatMessage } from "../../shared/types.js";
import { finalizeClaudeChatMessage } from "../mcp/awareness.js";
import { getOrCreateDocument } from "../yjs/provider.js";

/**
 * Finalize a streamed ACP chat reply in one `withMcp` transaction (ADR-060):
 * folds the `Y_MAP_CHAT_STREAM` sidecar (if any), commits the final text, and
 * strips `inProgress: true` so the row transitions from streaming to settled.
 */
export function finalizeAcpChatReply(id: string, finalText?: string): void {
  const ctrlDoc = getOrCreateDocument(CTRL_ROOM);
  const chatMap = ctrlDoc.getMap(Y_MAP_CHAT);
  const streamMap = ctrlDoc.getMap(Y_MAP_CHAT_STREAM);

  finalizeClaudeChatMessage(id);

  const existing = chatMap.get(id) as ChatMessage | undefined;
  if (!existing) return;
  const sidecar = streamMap.get(id);
  const sidecarText =
    sidecar instanceof Y.Text && sidecar.length > 0 ? sidecar.toString() : undefined;
  const resolvedText =
    finalText && finalText.length > 0 ? finalText : (sidecarText ?? existing.text);

  withMcp(ctrlDoc, () => {
    const next: ChatMessage = { ...existing, text: resolvedText };
    delete next.inProgress;
    chatMap.set(id, next);
    if (streamMap.has(id)) streamMap.delete(id);
  });
}
