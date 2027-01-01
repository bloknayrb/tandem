import * as Y from "yjs";
import { Y_MAP_CHAT, Y_MAP_CHAT_DOCUMENT_NAMES } from "../../shared/constants.js";
import { withBrowser } from "../../shared/origins.js";
import type { ChatMessage } from "../../shared/types.js";

type ComposedMessage = Pick<ChatMessage, "id" | "text" | "timestamp" | "documentId"> & {
  anchor?: ChatMessage["anchor"] | null;
};

/** The last segment of a document's name or path, or null for anything else. */
export function safeFileName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return value.split(/[\\/]/).pop()?.trim() || null;
}

/**
 * Write a chat message the user composed, with only the fields a window may
 * set, and the name of the document it was sent from.
 */
export function writeUserChat(
  ctrl: Y.Doc,
  { id, text, timestamp, documentId, anchor }: ComposedMessage,
  documentName: unknown,
): ChatMessage {
  const message: ChatMessage = {
    id,
    author: "user",
    text,
    timestamp,
    ...(documentId ? { documentId } : {}),
    ...(anchor ? { anchor } : { noQuote: true as const }),
    read: false,
  };
  const fileName = safeFileName(documentName);
  withBrowser(ctrl, () => {
    if (documentId && fileName) ctrl.getMap(Y_MAP_CHAT_DOCUMENT_NAMES).set(documentId, fileName);
    ctrl.getMap(Y_MAP_CHAT).set(id, message);
  });
  return message;
}
