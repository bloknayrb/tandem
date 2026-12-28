/**
 * Settling chat and thread rows when a reader acknowledges a cursor, and the chat side that ownership is wired to at boot.
 */
import * as Y from "yjs";
import {
  CTRL_ROOM,
  Y_MAP_ANNOTATION_REPLIES,
  Y_MAP_ANNOTATIONS,
  Y_MAP_CHAT,
} from "../../shared/constants.js";
import { withInternal, withMcp } from "../../shared/origins.js";
import { atMapKey } from "../../shared/sanitize.js";
import type { AnnotationReply, ChatMessage } from "../../shared/types.js";
import { narrowForChannel } from "../annotations/projection.js";
import { nextRev } from "../annotations/schema.js";
import { queueSnapshot } from "../annotations/sync.js";
import {
  boundThreadAnswers,
  isFinalClaudeThreadReply,
  settledThreadKeys,
  visibleThreadEntries,
} from "../annotations/thread-handled.js";
import { getFileSyncContextForDoc } from "../events/file-sync-registry.js";
import { channelVisibleReplies } from "../mcp/annotations.js";
import { isCountedClaudeRow, isLiveClaudeAck, settledChatIds } from "../mcp/chat-handled.js";
import { getCurrentDoc, getOpenDocs } from "../mcp/document.js";
import { YDocStore } from "../mcp/document-store.js";
import { deliveryRegistry, type ReaderCursor, seenBy } from "../mcp/inbox-cursor.js";
import { chatRowsOwedToFreshReader } from "../mcp/inbox-selection.js";
import { readModeState } from "../mode.js";
import { isLocalPeriodChat } from "../models/local-period.js";
import { getDocument, getOrCreateDocument } from "../yjs/provider.js";
import { chatDocumentOf, receivedChat, stampUserChat } from "./chat.js";
import { ledgerKey, waitingWrittenSince } from "./state.js";
import { type PollScope, viewOf } from "./types.js";

/**
 * The chat side of ownership (#2358, the chat owners PR, R2.2): what the
 * ownership module needs from chat, reached **only** through its
 * `setOwnershipChatSide` seam, which `index.ts` wires at boot. This file reads
 * no flag; nothing here runs unless an ownership decision, made flag on,
 * calls it, so every member uses the flag-on handled rule (`settledChatIds`:
 * a final reply's `replyTo` or `settles`, the posts PR, R3.2). Each member is
 * synchronous.
 */
export const ownershipChatSide = Object.freeze({
  /** The handled rule over the live chat rows (the posts PR, R3.2). */
  handledKeys(): ReadonlySet<string> {
    return settledChatIds(getOrCreateDocument(CTRL_ROOM).getMap(Y_MAP_CHAT));
  },
  /** The unhandled, non-local-period user messages that name `documentId`. */
  messagesOn(documentId: string): string[] {
    return unhandledUserChat((msg) => chatDocumentOf(msg) === documentId);
  },
  /** Every unhandled, non-local-period user message (#2358 PR 3b-2b4b, the self re-owe). */
  unhandledKeys(): string[] {
    return unhandledUserChat(() => true);
  },
  /**
   * The keys of the user chat rows a fresh cursor reader would be handed if
   * it may have them (#2358 PR 3b-2b1b-chat; `inbox-selection.ts`'
   * `chatRowsOwedToFreshReader`): user rows, not handled, not local-period
   * chat, not read, admitted by the chat item schema. Only user rows are
   * cloned, each in its own `try`, so a row `structuredClone` rejects is
   * skipped and hides nothing else. Writes nothing, logs nothing.
   */
  owedToFreshReader(): readonly string[] {
    const chatMap = getOrCreateDocument(CTRL_ROOM).getMap(Y_MAP_CHAT);
    const rows: { key: string; row: unknown }[] = [];
    chatMap.forEach((value, key) => {
      if (typeof value !== "object" || value === null) return;
      if ((value as Partial<ChatMessage>).author !== "user") return;
      try {
        rows.push({ key, row: structuredClone(value) });
      } catch {
        // Skipped: read as not waiting (fails closed for this row only).
      }
    });
    return chatRowsOwedToFreshReader({
      rows,
      handled: settledChatIds(chatMap),
      isLocalPeriodChat,
      writtenSince: waitingWrittenSince,
    });
  },
  /** The facts of the user row under `key`, or undefined. */
  message(key: string) {
    const value = getOrCreateDocument(CTRL_ROOM).getMap(Y_MAP_CHAT).get(key);
    if (typeof value !== "object" || value === null) return undefined;
    const msg = value as Partial<ChatMessage>;
    if (msg.author !== "user") return undefined;
    const documentId = chatDocumentOf(msg);
    const timestamp =
      typeof msg.timestamp === "number" && Number.isFinite(msg.timestamp)
        ? msg.timestamp
        : undefined;
    return {
      ...(documentId !== undefined ? { documentId } : {}),
      documentOpen: documentId !== undefined && getOpenDocs().has(documentId),
      localPeriod: isLocalPeriodChat(key),
      // #2358 PR 5d: the published pickup and stall clock. Only a flag-on
      // ownership decision calls this member.
      ...(timestamp !== undefined
        ? { timestamp, writtenThisRun: timestamp >= waitingWrittenSince }
        : {}),
    };
  },
  /**
   * The chat half of a handover (ownership design §6.5 steps 1 and 2, R6.1):
   * each key that is a user row, not local-period chat and not handled has
   * its chat entry retired and is written `read: false` with no `delivered`,
   * and every live acknowledgement of it (`inProgress`, not yet
   * `superseded`) is marked `superseded: true` (the posts PR, R3.3), in ONE
   * server-origin (`withInternal`) transaction, so every reader is owed it
   * again and the pickup row reads "waiting". The CTRL chat observer pushes
   * only on `add` and skips the `internal` origin, so no `chat:message` fires
   * and nothing is pushed.
   */
  reOwe(keys: readonly string[]): void {
    reOweChat(keys);
  },
  /**
   * Step 1 of `settles` (the posts PR, R3.4), first half: the reply row
   * under `rowKey` was just accepted; its target's earlier messages
   * (registry sequence AND timestamp at or below the target's, master's
   * `answeredBy` conjunction) that some model provably received
   * (`receivedChat`). A target with no registry entry settles only itself.
   * Writes nothing; the caller filters by scope and writes with
   * {@link ownershipChatSide.addSettles}.
   */
  settleCandidates(rowKey: string): string[] {
    const chatMap = getOrCreateDocument(CTRL_ROOM).getMap(Y_MAP_CHAT);
    const bound = settleBound(chatMap, rowKey);
    if (!bound) return [];
    return receivedChat(chatMap)
      .filter((h) => h.key !== bound.target && h.seq <= bound.seq && h.timestamp <= bound.timestamp)
      .map((h) => h.key);
  },
  /**
   * Step 1, second half: add `keys` (still user rows, not local-period chat,
   * not already listed) to the row's `settles`, in one `withMcp` write.
   * Returns the keys added.
   */
  addSettles(rowKey: string, keys: readonly string[]): string[] {
    const chatMap = getOrCreateDocument(CTRL_ROOM).getMap(Y_MAP_CHAT);
    return addSettles(chatMap, new Map([[rowKey, keys]]), () => true);
  },
});

/** A final reply row's target and its place in the hand-out order, or undefined. */
function settleBound(
  chatMap: Y.Map<unknown>,
  rowKey: string,
): { target: string; seq: number; timestamp: number } | undefined {
  const row = chatMap.get(rowKey);
  if (typeof row !== "object" || row === null) return undefined;
  const reply = row as Partial<ChatMessage>;
  if (!isCountedClaudeRow(reply)) return undefined;
  if (typeof reply.replyTo !== "string") return undefined;
  const target = chatMap.get(reply.replyTo) as Partial<ChatMessage> | undefined;
  const entry = deliveryRegistry.lookup("c", reply.replyTo, 0);
  if (!entry || typeof target?.timestamp !== "number") return undefined;
  return { target: reply.replyTo, seq: entry.seq, timestamp: target.timestamp };
}

/**
 * Add each row's candidate keys that are still user rows, not local-period
 * chat, accepted by `owns` and not already listed, to that row's `settles`,
 * in ONE `withMcp` transaction (nothing to add opens none). Returns the keys
 * added, once each.
 */
function addSettles(
  chatMap: Y.Map<unknown>,
  candidates: ReadonlyMap<string, readonly string[]>,
  owns: (key: string) => boolean,
): string[] {
  const writes = new Map<string, string[]>();
  const added = new Set<string>();
  for (const [rowKey, keys] of candidates) {
    const row = chatMap.get(rowKey) as Partial<ChatMessage> | undefined;
    const listed = new Set(Array.isArray(row?.settles) ? row.settles : []);
    const fresh: string[] = [];
    for (const key of keys) {
      if (listed.has(key) || fresh.includes(key)) continue;
      const msg = chatMap.get(key);
      if (typeof msg !== "object" || msg === null) continue;
      if ((msg as Partial<ChatMessage>).author !== "user" || isLocalPeriodChat(key)) continue;
      if (!owns(key)) continue;
      fresh.push(key);
    }
    if (fresh.length === 0) continue;
    writes.set(rowKey, [...listed, ...fresh].sort());
    for (const key of fresh) added.add(key);
  }
  if (writes.size === 0) return [];
  const ctrlDoc = getOrCreateDocument(CTRL_ROOM);
  withMcp(ctrlDoc, () => {
    for (const [rowKey, settles] of writes) {
      chatMap.set(rowKey, { ...(chatMap.get(rowKey) as ChatMessage), settles });
    }
  });
  return [...added];
}

/**
 * Step 2 of `settles` (the posts PR, R3.4, R3.8): a poll of the confirming
 * record just confirmed a hand-out, whose still-live entries are `confirmed`.
 * For each of that record's own reply rows (`rows`) whose target is in the
 * hand-out, the hand-out's earlier messages (sequence AND timestamp at or
 * below the target's) that `owns` accepts are added to its `settles`, in one
 * `withMcp` write. Returns the keys added.
 */
function settleHandOutRows(
  confirmed: ReadonlyArray<{ readonly base: string; readonly seq: number }>,
  rows: readonly string[],
  owns: (key: string) => boolean,
): string[] {
  if (rows.length === 0) return [];
  const chatMap = getOrCreateDocument(CTRL_ROOM).getMap(Y_MAP_CHAT);
  const inHandOut = new Set(confirmed.map((e) => e.seq));
  const candidates = new Map<string, string[]>();
  for (const rowKey of rows) {
    const bound = settleBound(chatMap, rowKey);
    if (!bound || !inHandOut.has(bound.seq)) continue;
    const earlier: string[] = [];
    for (const entry of confirmed) {
      if (entry.base === bound.target || entry.seq > bound.seq) continue;
      const ts = (chatMap.get(entry.base) as Partial<ChatMessage> | undefined)?.timestamp;
      if (typeof ts === "number" && ts <= bound.timestamp) earlier.push(entry.base);
    }
    if (earlier.length > 0) candidates.set(rowKey, earlier);
  }
  return candidates.size === 0 ? [] : addSettles(chatMap, candidates, owns);
}

/** The unhandled, non-local-period user messages `keep` accepts, by key. */
function unhandledUserChat(keep: (msg: Partial<ChatMessage>) => boolean): string[] {
  const chatMap = getOrCreateDocument(CTRL_ROOM).getMap(Y_MAP_CHAT);
  const handled = settledChatIds(chatMap);
  const keys: string[] = [];
  chatMap.forEach((value, key) => {
    if (typeof value !== "object" || value === null) return;
    const msg = value as Partial<ChatMessage>;
    if (msg.author !== "user" || !keep(msg)) return;
    if (handled.has(key) || isLocalPeriodChat(key)) return;
    keys.push(key);
  });
  return keys;
}

/** {@link ownershipChatSide}'s re-owe (R6.1; the posts PR, R3.3). */
function reOweChat(keys: readonly string[]): void {
  if (keys.length === 0) return;
  const ctrlDoc = getOrCreateDocument(CTRL_ROOM);
  const chatMap = ctrlDoc.getMap(Y_MAP_CHAT);
  const handled = settledChatIds(chatMap);
  const due = keys.filter((key) => {
    const live = chatMap.get(key);
    if (typeof live !== "object" || live === null) return false;
    const fromUser = (live as Partial<ChatMessage>).author === "user";
    return fromUser && !handled.has(key) && !isLocalPeriodChat(key);
  });
  for (const key of due) {
    const entry = deliveryRegistry.lookup("c", key, 0);
    if (entry) deliveryRegistry.retire(entry);
  }
  const writes = due.filter((key) => {
    const msg = chatMap.get(key) as ChatMessage;
    return msg.read !== false || msg.delivered !== undefined;
  });
  // Every live acknowledgement of a re-owed message (design §6.5 step 2).
  const dueSet = new Set(due);
  const acknowledgements: string[] = [];
  chatMap.forEach((value, key) => {
    if (typeof value !== "object" || value === null) return;
    const row = value as Partial<ChatMessage>;
    if (!isLiveClaudeAck(row)) return;
    if (typeof row.replyTo === "string" && dueSet.has(row.replyTo)) acknowledgements.push(key);
  });
  if (writes.length === 0 && acknowledgements.length === 0) return;
  withInternal(ctrlDoc, () => {
    for (const key of writes) {
      const { delivered: _delivered, ...rest } = chatMap.get(key) as ChatMessage;
      chatMap.set(key, { ...rest, read: false });
    }
    for (const key of acknowledgements) {
      chatMap.set(key, { ...(chatMap.get(key) as ChatMessage), superseded: true });
    }
  });
}

/**
 * Apply a cursor reader's acknowledgement — everything its cursor says reached
 * it — before collecting:
 *  - chat: stamp `read: true` on each unread user message it acknowledges, in
 *    ONE `withMcp` transaction, each against the LIVE value (as the cursor-less
 *    stamp does). Nothing to stamp opens no transaction at all, so a repeat
 *    with the same cursor writes nothing.
 *  - documents: record the acknowledgement in the registry, which only moves
 *    what a FRESH reader is owed (see `inbox-cursor.ts`).
 *  - the cursor's chat hand-out token, if any: what that response handed out
 *    is now `received` (the only proof `answeredBy` accepts).
 * A fresh cursor acknowledges nothing.
 */
export function acknowledgeCursor(reader: ReaderCursor, poll: PollScope): void {
  for (const scope of deliveryRegistry.documentScopes()) {
    // Flag on (the scope PR, R1.4): only documents in the caller's scope as
    // it stands when the poll begins, and documents that are not open. A
    // reader's mark passing another owner's entries never hides them from a
    // fresh reader.
    if (poll.scoped) {
      const standing = poll.scopeOf(scope);
      if (standing === "neither" || standing === "unread") continue;
    }
    deliveryRegistry.acknowledge(scope, viewOf(reader, scope));
  }
  // #2360's second step (the plan's §3), ownership on: this caller's accepted
  // final thread replies gain what this acknowledgement confirmed and the
  // registry had handed out before each reply. After the documents'
  // acknowledgement above, in the same step, so a poll that fails later
  // cannot lose it.
  if (poll.scoped) {
    poll.settleThreadReplies((writes) => settleThreadReplyRows(writes, reader, poll));
  }
  if (reader.handOut !== undefined) {
    const confirmed = deliveryRegistry.confirmHandOut(reader.handOut);
    // Ownership on (the posts PR, R3.4 step 2, R3.8): the confirmed hand-out's
    // batch is settled on this caller's own reply rows now, in the same step
    // that spent the token, so a poll that fails after this point cannot lose
    // it. Off, nothing (the token's spend is master's).
    if (poll.scoped && confirmed.length > 0) {
      poll.settleHandOut((rows, owns) => settleHandOutRows(confirmed, rows, owns));
    }
  }
  const view = reader.chat;
  if (view.mark === null) return;
  const chatMap = getOrCreateDocument(CTRL_ROOM).getMap(Y_MAP_CHAT);
  const keys: string[] = [];
  // Flag on (the chat owners PR, R4.5): only messages the caller owns as the
  // poll begins, or that are handled. One session's acknowledgement never
  // hides a message from its owner or from a fresh reader that may take it.
  const handled = poll.scoped ? settledChatIds(chatMap) : undefined;
  chatMap.forEach((value, key) => {
    if (typeof value !== "object" || value === null) return;
    const msg = value as Partial<ChatMessage>;
    if (msg.author !== "user") return;
    const entry = deliveryRegistry.lookup("c", key, 0);
    if (!entry || !seenBy(view, entry)) return;
    if (
      handled !== undefined &&
      !handled.has(key) &&
      poll.chatScopeOf(key, chatDocumentOf(msg)) !== "owns"
    ) {
      return;
    }
    deliveryRegistry.markAcked(entry);
    if (!msg.read) keys.push(key);
  });
  stampUserChat(keys, "read");
}

/**
 * The second step of #2360's `answers` (`docs/plans/2360-thread-replies.md`
 * §3). For each accepted final thread reply of this caller (`writes`) on a
 * document the caller HOLDS in this poll's snapshot: append to the reply's
 * `answers` every entry of its thread that is visible now (the read path's
 * gates, `visibleThreadEntries`), not already listed by a final Claude reply
 * on the thread, and whose registry entry is live, acknowledged, seen by this
 * cursor (`seenBy`: this acknowledgement confirmed it), was registered above
 * the caller's hold mark (`holdSinceSeq`; PR B: a fresh cursor reads what
 * ANY reader acknowledged as seen, so an entry another reader acknowledged
 * while the document was unowned would otherwise pass) and was handed out at
 * or below the reply's `seqAtAccept` (so an entry that arrived after the reply
 * is never listed). Bounded like the write (`boundThreadAnswers`).
 *
 * A fresh cursor (null mark) acknowledges nothing and appends nothing. One
 * `withInternal` write per document (Critical Rule 2: server bookkeeping on a
 * server-only field; it derives no event), each changed row with a new `rev`,
 * then a queued snapshot (`internal` is skipped by durable sync).
 *
 * Returns the reply ids no later poll can add to, for the ownership module to
 * forget (review: otherwise every poll re-walks every remembered reply): one
 * on a document the caller no longer holds or that is closed (a handover or a
 * close retires the entries it could list), one whose row is gone or no longer
 * a final Claude reply, and one this cursor has now seen past (`mark` at or
 * above its `seqAtAccept`, with no held seq at or below it), since every entry
 * it could list is then confirmed or never will be by this reader.
 */
function settleThreadReplyRows(
  writes: Parameters<Parameters<PollScope["settleThreadReplies"]>[0]>[0],
  reader: ReaderCursor,
  poll: PollScope,
): string[] {
  const done: string[] = [];
  const byDocument = new Map<string, (typeof writes)[number][]>();
  for (const write of writes) {
    const list = byDocument.get(write.documentId);
    if (list) list.push(write);
    else byDocument.set(write.documentId, [write]);
  }
  const mode = readModeState();
  for (const [documentId, documentWrites] of byDocument) {
    const doc = getCurrentDoc(documentId);
    const ydoc = getDocument(documentId);
    if (!doc || !ydoc || poll.scopeOf(documentId) !== "holds") {
      for (const write of documentWrites) done.push(write.replyId);
      continue;
    }
    const view = viewOf(reader, documentId);
    if (view.mark === null) continue;
    const mark = view.mark;
    const seenPast = (write: { seqAtAccept: number }) =>
      mark >= write.seqAtAccept && ![...view.held].some((seq) => seq <= write.seqAtAccept);
    const reconciled = new YDocStore(ydoc, doc.filePath, doc.id).reconciled();
    const annotations = ydoc.getMap(Y_MAP_ANNOTATIONS);
    const replies = ydoc.getMap(Y_MAP_ANNOTATION_REPLIES);
    const updates = new Map<string, AnnotationReply>();
    /** Keys this pass already added, per thread, so two replies never list one key. */
    const addedOn = new Map<string, Set<string>>();
    for (const write of documentWrites) {
      const row = updates.get(write.replyId) ?? replies.get(write.replyId);
      if (
        !isFinalClaudeThreadReply(row) ||
        (row as AnnotationReply).annotationId !== write.annotationId
      ) {
        done.push(write.replyId);
        continue;
      }
      if (seenPast(write)) done.push(write.replyId);
      const current = row as AnnotationReply;
      const narrowed = narrowForChannel(annotations.get(write.annotationId));
      if (narrowed === null) continue;
      const parent = atMapKey(write.annotationId, narrowed);
      const settled = settledThreadKeys(replies.values(), write.annotationId);
      const added = addedOn.get(write.annotationId) ?? new Set<string>();
      const fresh: string[] = [];
      const since = write.holdSinceSeq;
      // Not held now (a re-entrant change since the snapshot): list nothing.
      if (since === undefined) continue;
      for (const entry of visibleThreadEntries(
        parent,
        channelVisibleReplies(reconciled, parent),
        mode,
      )) {
        if (settled.has(entry.key) || added.has(entry.key)) continue;
        const confirmed = deliveryRegistry
          .versionsOf(entry.kind, ledgerKey(documentId, entry.id))
          .some(
            (e) =>
              e.acked &&
              e.editedAt >= entry.version &&
              e.seq > since &&
              e.seq <= write.seqAtAccept &&
              seenBy(view, e),
          );
        if (confirmed) fresh.push(entry.key);
      }
      if (fresh.length === 0) continue;
      const listed = current.answers ?? [];
      const answers = boundThreadAnswers([...listed, ...fresh]);
      if (answers.length === listed.length) continue;
      for (const key of answers.slice(listed.length)) added.add(key);
      addedOn.set(write.annotationId, added);
      // `nextRev(current)`: a real bump, so the appended row beats the file's
      // older copy at the next merge (`pickWinner`); `nextRev()` is `rev: 1`.
      updates.set(write.replyId, { ...current, answers, rev: nextRev(current) });
    }
    if (updates.size === 0) continue;
    withInternal(ydoc, () => {
      for (const [key, value] of updates) replies.set(key, value);
    });
    const ctx = getFileSyncContextForDoc(ydoc);
    if (ctx) queueSnapshot(ctx);
  }
  return done;
}
