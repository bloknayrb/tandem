/**
 * Event types for the Tandem → Claude Code channel.
 *
 * These events flow from browser-originated Y.Map changes through an SSE
 * endpoint to the channel shim, which pushes them into Claude Code as
 * `notifications/claude/channel` messages.
 *
 * This module lives in `src/shared/` so that `src/channel/` and
 * `src/monitor/` can import wire-protocol types without crossing the
 * server layer boundary.
 */

import { MODE_RELEASE_WAKE_ID_PREFIX } from "../constants.js";
import type { Annotation, AnnotationType, ReplyAuthor } from "../types.js";

// --- Per-event payload interfaces ---

export interface AnnotationCreatedPayload {
  annotationId: string;
  annotationType: AnnotationType;
  content: string;
  textSnippet: string;
  hasSuggestedText?: boolean;
}

export interface AnnotationAcceptedPayload {
  annotationId: string;
  textSnippet: string;
}

export interface AnnotationDismissedPayload {
  annotationId: string;
  textSnippet: string;
  /** Present when nobody clicked Dismiss: the user's edit deleted the annotated text. */
  reason?: "text-deleted";
}

export interface ChatMessagePayload {
  messageId: string;
  text: string;
  replyTo: string | null;
  anchor: { from: number; to: number; textSnapshot: string } | null;
  /** Buffered selection context at the time the chat message was sent. */
  selection?: { from: number; to: number; selectedText: string } | { selectedText: string };
}

export interface DocumentOpenedPayload {
  fileName: string;
  format: string;
}

export interface DocumentClosedPayload {
  fileName: string;
}

export interface AnnotationReplyPayload {
  annotationId: string;
  replyId: string;
  replyText: string;
  replyAuthor: ReplyAuthor;
  textSnippet: string;
  /**
   * Who created the PARENT annotation (#2196) — whether a user's reply is an
   * answer to Claude, which is the one kind of reply that starts a stopped
   * Tandem's Claude (`isStartWorthy`). Nothing new to Claude: the parent is a
   * record it can already read, author included. Notes never reach here
   * (`narrowForChannel` refuses them).
   */
  parentAuthor: Annotation["author"];
  /**
   * Set (only ever `true`) on a USER reply in a thread that already holds a
   * final Claude reply (#2360 PR B; Bryan's Q6, "Yes, start it"): the user is
   * following up on Claude's answer to their own comment, so it starts a
   * stopped Tandem's Claude as a reply on Claude's own thread does
   * (`isStartWorthy`). Written only while ownership is on (the reply observer
   * reads the fail-closed grant), so a dark build's payload is unchanged.
   */
  threadAnswered?: true;
}

export interface DocumentSwitchedPayload {
  fileName: string;
}

export interface AnnotationEditedPayload {
  annotationId: string;
  content: string;
  textSnippet: string;
  editedAt: number;
}

// --- Discriminated union ---

interface TandemEventBase {
  /** Timestamp-based unique ID for SSE `Last-Event-ID` reconnection. Format: `evt_<timestamp>_<rand>`. Roughly ordered but not strictly monotonic. */
  id: string;
  timestamp: number;
  /** Which document this event relates to (absent for global events). */
  documentId?: string;
}

export type TandemEvent =
  | (TandemEventBase & { type: "annotation:created"; payload: AnnotationCreatedPayload })
  | (TandemEventBase & { type: "annotation:accepted"; payload: AnnotationAcceptedPayload })
  | (TandemEventBase & { type: "annotation:dismissed"; payload: AnnotationDismissedPayload })
  | (TandemEventBase & { type: "annotation:reply"; payload: AnnotationReplyPayload })
  | (TandemEventBase & { type: "chat:message"; payload: ChatMessagePayload })
  | (TandemEventBase & { type: "document:opened"; payload: DocumentOpenedPayload })
  | (TandemEventBase & { type: "document:closed"; payload: DocumentClosedPayload })
  | (TandemEventBase & { type: "document:switched"; payload: DocumentSwitchedPayload })
  | (TandemEventBase & { type: "annotation:edited"; payload: AnnotationEditedPayload });

/** Union of all event type discriminants. */
export type TandemEventType = TandemEvent["type"];

// Re-export from shared utils (single ID generation pattern)
export { generateEventId } from "../utils.js";

// --- Parse guard for SSE consumers ---

// A Record keyed by the union, so adding a member to `TandemEvent` is a compile
// error here until it is listed — and the channel shim's instructions, which
// name every type from `TANDEM_EVENT_TYPES`, pick it up without an edit.
const EVENT_TYPE_KEYS: Record<TandemEventType, true> = {
  "annotation:created": true,
  "annotation:accepted": true,
  "annotation:dismissed": true,
  "annotation:edited": true,
  "annotation:reply": true,
  "chat:message": true,
  "document:opened": true,
  "document:closed": true,
  "document:switched": true,
};

/** Every `TandemEventType`, in a stable order. */
export const TANDEM_EVENT_TYPES = Object.keys(EVENT_TYPE_KEYS) as readonly TandemEventType[];

const VALID_EVENT_TYPES = new Set<TandemEventType>(TANDEM_EVENT_TYPES);

/**
 * The channel shim's `event_type` for its one-time licence-refusal notice. Not a
 * `TandemEventType`: the shim emits it itself, never the server's event queue.
 */
export const LICENSE_REFUSED_EVENT_TYPE = "license_refused";

/**
 * Validate a JSON-parsed value as a TandemEvent.
 * Used by the event-bridge to safely consume SSE data.
 */
export function parseTandemEvent(raw: unknown): TandemEvent | null {
  if (
    typeof raw !== "object" ||
    raw === null ||
    !("id" in raw) ||
    typeof (raw as Record<string, unknown>).id !== "string" ||
    !("type" in raw) ||
    !VALID_EVENT_TYPES.has((raw as Record<string, unknown>).type as TandemEventType) ||
    !("timestamp" in raw) ||
    typeof (raw as Record<string, unknown>).timestamp !== "number" ||
    !("payload" in raw) ||
    typeof (raw as Record<string, unknown>).payload !== "object"
  ) {
    return null;
  }
  return raw as TandemEvent;
}

/**
 * A synthetic wake the server minted (the Solo release, the switch back of
 * who answers chat): the disjoint `wake_` id namespace AND no document. Every
 * real `annotation:created` names its document, so a client that writes a
 * comment whose id starts `wake_` is still rendered as the user's comment.
 */
function isSyntheticWake(event: TandemEvent): boolean {
  if (event.type !== "annotation:created" || event.documentId) return false;
  const id = event.payload.annotationId;
  return typeof id === "string" && id.startsWith(MODE_RELEASE_WAKE_ID_PREFIX);
}

/** `annotation:dismissed`'s line; an automatic dismissal says why. */
function dismissedLine(payload: AnnotationDismissedPayload, doc: string): string {
  const { annotationId, textSnippet, reason } = payload;
  const quoted = textSnippet ? ` ("${textSnippet}")` : "";
  if (reason === "text-deleted") {
    return `User's edit deleted the text of annotation ${annotationId}${quoted}, so it was dismissed automatically${doc}`;
  }
  return `User dismissed annotation ${annotationId}${quoted}${doc}`;
}

/**
 * Convert a TandemEvent into a human-readable string for the channel `content` field.
 * Claude sees this text inside `<channel source="tandem-channel">` tags.
 */
export function formatEventContent(event: TandemEvent): string {
  const doc = event.documentId ? ` [doc: ${event.documentId}]` : "";

  switch (event.type) {
    case "annotation:created": {
      const { annotationType, content, textSnippet, hasSuggestedText } = event.payload;
      // A synthetic wake (the Solo release, the switch back of who answers
      // chat, #1123 A2): no user created anything, and there is no annotation
      // to look up, so its own text alone.
      if (isSyntheticWake(event)) return `${content}${doc}`;
      const snippet = textSnippet ? ` on "${textSnippet}"` : "";
      const label = hasSuggestedText ? "replacement" : annotationType;
      return `User created ${label}${snippet}: ${content || "(no content)"}${doc}`;
    }
    case "annotation:accepted": {
      const { annotationId, textSnippet } = event.payload;
      return `User accepted annotation ${annotationId}${textSnippet ? ` ("${textSnippet}")` : ""}${doc}`;
    }
    case "annotation:dismissed": {
      return dismissedLine(event.payload, doc);
    }
    case "annotation:edited": {
      const { content } = event.payload;
      return `User edited annotation: "${content}"${doc}`;
    }
    case "annotation:reply": {
      const { annotationId, replyAuthor, replyText, textSnippet } = event.payload;
      const who = replyAuthor === "claude" ? "Claude" : "User";
      const snippet = textSnippet ? ` (on "${textSnippet}")` : "";
      return `${who} replied to annotation ${annotationId}${snippet}: ${replyText}${doc}`;
    }
    case "chat:message": {
      const { text, replyTo, selection } = event.payload;
      const reply = replyTo ? ` (replying to ${replyTo})` : "";
      const sel =
        selection && selection.selectedText
          ? ` [selection: "${selection.selectedText}"${"from" in selection ? ` (${selection.from}-${selection.to})` : ""}]`
          : "";
      return `User says${reply}: ${text}${sel}${doc}`;
    }
    // Neutral, not "User opened …" (#2069): these are derived from the server's
    // own tab-list broadcast, which Claude's `tandem_open` and tab switches go
    // through too, so the actor is not known here.
    case "document:opened": {
      const { fileName, format } = event.payload;
      return `Document opened: ${fileName} (${format})${doc}`;
    }
    case "document:closed": {
      const { fileName } = event.payload;
      return `Document closed: ${fileName}${doc}`;
    }
    case "document:switched": {
      const { fileName } = event.payload;
      return `Active document switched to: ${fileName}${doc}`;
    }
    default: {
      const _exhaustive: never = event;
      void _exhaustive;
      return `Unknown event${doc}`;
    }
  }
}

/**
 * Build the `meta` record for a channel notification.
 * Keys use underscores only (Channels API silently drops hyphenated keys).
 */
export function formatEventMeta(event: TandemEvent): Record<string, string> {
  const meta: Record<string, string> = {
    event_type: event.type,
  };
  if (event.documentId) meta.document_id = event.documentId;

  switch (event.type) {
    case "annotation:created":
      // A synthetic wake's id names no annotation: never hand it to Claude.
      if (!isSyntheticWake(event)) {
        meta.annotation_id = event.payload.annotationId;
      }
      break;
    case "annotation:accepted":
    case "annotation:dismissed":
      meta.annotation_id = event.payload.annotationId;
      break;
    case "annotation:edited":
      meta.annotation_id = event.payload.annotationId;
      meta.edited_at = String(event.payload.editedAt);
      break;
    case "annotation:reply":
      meta.annotation_id = event.payload.annotationId;
      meta.reply_id = event.payload.replyId;
      break;
    case "chat:message":
      meta.message_id = event.payload.messageId;
      if (event.payload.selection?.selectedText) meta.has_selection = "true";
      break;
    case "document:opened":
    case "document:closed":
    case "document:switched":
      break;
    default: {
      const _exhaustive: never = event;
      void _exhaustive;
      break;
    }
  }

  return meta;
}
