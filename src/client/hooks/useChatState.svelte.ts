import { untrack } from "svelte";
import * as Y from "yjs";
import { API_CHAT } from "../../shared/api-paths";
import {
  Y_MAP_CHAT,
  Y_MAP_CHAT_DOCUMENT_NAMES,
  Y_MAP_CHAT_SEEN,
  Y_MAP_CHAT_SEEN_INITIALIZED,
  Y_MAP_CHAT_STREAM,
} from "../../shared/constants";
import { withBrowser } from "../../shared/origins";
import type { CapturedAnchor, ChatMessage } from "../../shared/types";
import { generateMessageId } from "../../shared/utils";
import { createReplyDetector } from "../notifications/reply-detector";
import { unfinishedReplies } from "../notifications/unfinished-replies";
import { MCP_BASE_URL } from "../utils/backend-ports";
import { createChatAnswerer } from "./useChatAnswerer.svelte";

const MAX_SEEN_MESSAGE_IDS = 400;

function getReferencedDocumentIds(messages: readonly ChatMessage[]): Set<string> {
  return new Set(
    messages.flatMap((message) =>
      typeof message.documentId === "string" && message.documentId ? [message.documentId] : [],
    ),
  );
}

export interface ChatState {
  readonly messages: ChatMessage[];
  readonly documentFileNames: ReadonlyMap<string, string>;
  readonly initialSyncComplete: boolean;
  readonly unreadCount: number;
  /** Has any window acknowledged this message? Reads the shared seen map directly. */
  isSeen(messageId: string): boolean;
  send(text: string, documentId?: string, anchor?: CapturedAnchor | null): boolean;
  clear(): Promise<number>;
}

export function createChatState(options: {
  getCtrlYdoc: () => Y.Doc | null;
  getInitialSyncComplete: () => boolean;
  getInitialClaudeMessageIds: () => readonly string[];
  getOpenDocuments: () => readonly { id: string; fileName: string }[];
  getVisible: () => boolean;
  /**
   * Called with the Claude replies that arrived live (#2168) — never history,
   * never an `inProgress` ack. See `notifications/reply-detector.ts`.
   */
  onClaudeReplies?: (replies: ChatMessage[]) => void;
  /**
   * Called with the notice rows (`isChatNoticeRow`) that arrived live, by the
   * same baseline rules as `onClaudeReplies` (#1123 part B, R6.2): for the
   * chat panel's live region and the chat-answerer store's trigger. Never
   * called while `BYO_MODELS_ENABLED` is off.
   */
  onNoticeRows?: (notices: ChatMessage[]) => void;
  /**
   * Called synchronously from `send()` with the row just written — from the
   * user's send handler, never inside a reaction (#1123 part B, R1.2, R5.1).
   */
  onSent?: (message: ChatMessage) => void;
}): ChatState {
  let messages = $state<ChatMessage[]>([]);
  let streamingIds = $state<ReadonlySet<string>>(new Set());
  let seenIds = $state(new Set<string>());
  let documentFileNames = $state(new Map<string, string>());
  const chatAnswerer = createChatAnswerer();
  // #2499: the local model's row counts as a reply once its run has ended.
  // Until then it is neither unread nor seen, so a user who saw its first words
  // and left the chat is still told when the answer is there.
  const unfinished = $derived(unfinishedReplies(messages, chatAnswerer.runGeneration, Date.now()));
  const finishedReplies = $derived(
    messages.filter((message) => message.author === "claude" && !unfinished.has(message.id)),
  );
  const unreadCount = $derived(
    options.getInitialSyncComplete()
      ? finishedReplies.filter((message) => !seenIds.has(message.id)).length
      : 0,
  );

  function refresh(doc: Y.Doc): void {
    const next: ChatMessage[] = [];
    // #1340: while a message streams, its full text-so-far lives in the
    // chatStream sidecar Y.Text and the chat row's `text` is deliberately
    // stale — compose here so every downstream consumer (ChatPanel, export,
    // insert, unread accounting) sees the live text without knowing about
    // the sidecar. instanceof guards against malformed foreign values.
    const streamMap = doc.getMap(Y_MAP_CHAT_STREAM);
    const streaming = new Set<string>();
    doc.getMap(Y_MAP_CHAT).forEach((value) => {
      const msg = value as ChatMessage;
      const live = streamMap.get(msg.id);
      if (live instanceof Y.Text) streaming.add(msg.id);
      next.push(live instanceof Y.Text ? { ...msg, text: live.toString() } : msg);
    });
    next.sort((a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id));
    messages = next;
    streamingIds = streaming;
    const seen = doc.getMap(Y_MAP_CHAT_SEEN);
    seenIds = new Set(
      Array.from(seen.entries())
        .filter(([id, value]) => id !== Y_MAP_CHAT_SEEN_INITIALIZED && value === true)
        .map(([id]) => id),
    );
    const referencedDocumentIds = getReferencedDocumentIds(next);
    const names = doc.getMap(Y_MAP_CHAT_DOCUMENT_NAMES);
    documentFileNames = new Map(
      Array.from(names.entries()).flatMap(([id, value]) => {
        if (!referencedDocumentIds.has(id)) return [];
        const fileName = safeFileName(value);
        return fileName ? [[id, fileName] as const] : [];
      }),
    );
  }

  function safeFileName(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const fileName = value.split(/[\\/]/).pop()?.trim();
    return fileName ? fileName : null;
  }

  function pruneSeen(doc: Y.Doc): void {
    const seen = doc.getMap(Y_MAP_CHAT_SEEN);
    const keep = new Set(
      messages
        .filter((message) => message.author === "claude")
        .slice(-MAX_SEEN_MESSAGE_IDS)
        .map((message) => message.id),
    );
    for (const key of seen.keys()) {
      if (key !== Y_MAP_CHAT_SEEN_INITIALIZED && !keep.has(key)) seen.delete(key);
    }
  }

  function acknowledgeIds(doc: Y.Doc, ids: readonly string[], baseline = false): void {
    const seen = doc.getMap(Y_MAP_CHAT_SEEN);
    withBrowser(doc, () => {
      if (baseline && seen.get(Y_MAP_CHAT_SEEN_INITIALIZED) !== true) {
        seen.set(Y_MAP_CHAT_SEEN_INITIALIZED, true);
      }
      for (const id of ids) if (seen.get(id) !== true) seen.set(id, true);
      pruneSeen(doc);
    });
  }

  function acknowledgeVisibleMessages(doc: Y.Doc): void {
    acknowledgeIds(
      doc,
      finishedReplies.map((message) => message.id),
    );
  }

  $effect(() => {
    const doc = options.getCtrlYdoc();
    if (!doc) {
      messages = [];
      streamingIds = new Set();
      seenIds = new Set();
      documentFileNames = new Map();
      return;
    }
    const chat = doc.getMap(Y_MAP_CHAT);
    const seen = doc.getMap(Y_MAP_CHAT_SEEN);
    const names = doc.getMap(Y_MAP_CHAT_DOCUMENT_NAMES);
    const stream = doc.getMap(Y_MAP_CHAT_STREAM);
    const observer = () => refresh(doc);
    chat.observe(observer);
    seen.observe(observer);
    names.observe(observer);
    // DEEP observe, deliberately: a plain `observe` fires only on key
    // add/delete, not on edits inside a nested Y.Text — the live streaming
    // bubble would freeze at its first flush (#1340). Resolved inside this
    // $effect keyed on getCtrlYdoc(), so generation-gate provider rebuilds
    // re-attach exactly like the three observers above.
    stream.observeDeep(observer);
    observer();
    return () => {
      chat.unobserve(observer);
      seen.unobserve(observer);
      names.unobserve(observer);
      stream.unobserveDeep(observer);
    };
  });

  // Do not baseline an empty pre-sync document. The provider's first synced
  // boundary establishes the authoritative history for first-rollout marking.
  $effect(() => {
    const doc = options.getCtrlYdoc();
    const synced = options.getInitialSyncComplete();
    const initialClaudeIds = options.getInitialClaudeMessageIds();
    void messages;
    if (!doc || !synced) return;
    const seen = doc.getMap(Y_MAP_CHAT_SEEN);
    if (seen.get(Y_MAP_CHAT_SEEN_INITIALIZED) !== true) {
      acknowledgeIds(
        doc,
        initialClaudeIds.filter((id) => !unfinished.has(id)),
        true,
      );
      return;
    }
    if (options.getVisible()) acknowledgeVisibleMessages(doc);
  });

  // #2168: announce live Claude replies. Runs off `messages` rather than from
  // inside `refresh()` so it never executes inside the observer-attach effect,
  // and the callback runs untracked so whatever it reads (settings, window
  // focus) does not become a dependency of this effect.
  const replyDetector = createReplyDetector();
  $effect(() => {
    const onClaudeReplies = options.onClaudeReplies;
    const doc = options.getCtrlYdoc();
    const synced = options.getInitialSyncComplete();
    const baselineIds = options.getInitialClaudeMessageIds();
    const current = messages;
    const streaming = streamingIds;
    if (!onClaudeReplies || !doc) return;
    const fresh = replyDetector.observe({
      doc,
      synced,
      baselineIds,
      messages: current,
      streamingIds: streaming,
      unfinished,
    });
    if (fresh.length > 0) untrack(() => onClaudeReplies(fresh));
  });

  // #1123 part B: the same, for notice rows (never replies, never chimed).
  const noticeDetector = createReplyDetector({ select: "notices" });
  $effect(() => {
    const onNoticeRows = options.onNoticeRows;
    const doc = options.getCtrlYdoc();
    const synced = options.getInitialSyncComplete();
    const baselineIds = options.getInitialClaudeMessageIds();
    const current = messages;
    const streaming = streamingIds;
    if (!onNoticeRows || !doc) return;
    const fresh = noticeDetector.observe({
      doc,
      synced,
      baselineIds,
      messages: current,
      streamingIds: streaming,
    });
    if (fresh.length > 0) untrack(() => onNoticeRows(fresh));
  });

  // Keep path-free names only for documents referenced by current chat. An
  // open document alone is not permission to copy its filename into CTRL.
  // Existing names survive tab closure while their messages remain.
  $effect(() => {
    const doc = options.getCtrlYdoc();
    const synced = options.getInitialSyncComplete();
    const openDocuments = options.getOpenDocuments();
    void messages;
    if (!doc || !synced) return;
    const referencedDocumentIds = getReferencedDocumentIds(messages);
    const names = doc.getMap(Y_MAP_CHAT_DOCUMENT_NAMES);
    withBrowser(doc, () => {
      for (const [id, value] of names.entries()) {
        if (!referencedDocumentIds.has(id)) {
          names.delete(id);
          continue;
        }
        const sanitized = safeFileName(value);
        if (!sanitized) names.delete(id);
        else if (sanitized !== value) names.set(id, sanitized);
      }
      for (const open of openDocuments) {
        if (!referencedDocumentIds.has(open.id)) continue;
        const fileName = safeFileName(open.fileName);
        if (fileName && names.get(open.id) !== fileName) names.set(open.id, fileName);
      }
    });
  });

  return {
    get messages() {
      return messages;
    },
    get initialSyncComplete() {
      return options.getInitialSyncComplete();
    },
    get documentFileNames() {
      return documentFileNames;
    },
    get unreadCount() {
      return unreadCount;
    },
    isSeen(messageId) {
      return options.getCtrlYdoc()?.getMap(Y_MAP_CHAT_SEEN).get(messageId) === true;
    },
    send(text, documentId, anchor) {
      const doc = options.getCtrlYdoc();
      const trimmed = text.trim();
      if (!doc || !trimmed) return false;
      const message: ChatMessage = {
        id: generateMessageId(),
        author: "user",
        text: trimmed,
        timestamp: Date.now(),
        ...(documentId ? { documentId } : {}),
        ...(anchor ? { anchor } : {}),
        read: false,
      };
      withBrowser(doc, () => {
        if (documentId) {
          const open = options.getOpenDocuments().find((candidate) => candidate.id === documentId);
          const fileName = safeFileName(open?.fileName);
          if (fileName) doc.getMap(Y_MAP_CHAT_DOCUMENT_NAMES).set(documentId, fileName);
        }
        doc.getMap(Y_MAP_CHAT).set(message.id, message);
      });
      options.onSent?.(message);
      return true;
    },
    async clear() {
      const response = await fetch(`${MCP_BASE_URL}${API_CHAT}`, {
        method: "DELETE",
      });
      const result = (await response.json().catch(() => null)) as {
        cleared?: number;
        message?: string;
      } | null;
      if (!response.ok) throw new Error(result?.message ?? "Chat history could not be cleared.");
      return result?.cleared ?? 0;
    },
  };
}
