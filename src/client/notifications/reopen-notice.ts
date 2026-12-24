import type { TandemNotification } from "../../shared/types.js";

const MESSAGES = {
  "version-history-closed": "Reopen the document to see its version history.",
  "scratchpad-closed": "That scratchpad has been closed.",
  "retry-unavailable": "Reopen the document to retry the save.",
};

/**
 * An action on a document that has been closed since it was offered. The id is
 * fixed per document (it matches the dedupKey), so repeat clicks land on one row.
 */
export function reopenNotice(kind: keyof typeof MESSAGES, documentId: string): TandemNotification {
  return {
    id: `${kind}-${documentId}`,
    type: "general-error",
    severity: "warning",
    message: MESSAGES[kind],
    dedupKey: `${kind}:${documentId}`,
    timestamp: Date.now(),
  };
}
