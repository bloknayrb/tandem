/**
 * The chat half of a poll: which user messages are unread or unanswered, and the read and delivered stamps.
 */
import * as Y from "yjs";
import { CTRL_ROOM, Y_MAP_CHAT } from "../../shared/constants.js";
import { withInternal, withMcp } from "../../shared/origins.js";
import type { ChatMessage } from "../../shared/types.js";
import { settledChatIds } from "../mcp/chat-handled.js";
import {
  CHAT_SCOPE,
  deliveryRegistry,
  type RegistryEntry,
  type ScopeView,
  seenBy,
} from "../mcp/inbox-cursor.js";
import { inboxChatMessageSchema } from "../mcp/output-schemas.js";
import { isLocalPeriodChat, wasOwedAtSwitch } from "../models/local-period.js";
import { inboxOwnership } from "../sessions/ownership.js";
import { getOrCreateDocument } from "../yjs/provider.js";
import { chatCommitFaultForTests, logInboxDrop } from "./state.js";
import type { PollScope } from "./types.js";

/**
 * Stamp a user chat message `read: true` because Claude answered it, so a session
 * that got the message PUSHED (never stamped by `tandem_checkInbox`) is not handed
 * it again on its next poll, and the editor's pickup row moves off "waiting".
 *
 * Called by `tandem_reply` and `/api/channel-reply` only — deliberately NOT folded
 * into `appendClaudeChatMessage`, one of whose callers, the local-model collaborator,
 * replies to every chat in Tandem mode: stamping on its behalf would hide every
 * message from Claude's inbox.
 *
 * Only the named message is stamped. The earlier messages of its batch that a
 * reply also answers ({@link answeredBy}) are, by that rule, ones a cursor
 * reader acknowledged after being handed them, and that acknowledgement
 * stamped `read` itself.
 *
 * Only an unread USER message is touched; an unknown id, a Claude row or an
 * already-read one writes nothing.
 *
 * @returns whether `messageId` names a user message at all (read or not), so a
 *   caller can tell Claude its `replyTo` pointed nowhere instead of letting the
 *   mismatch pass silently.
 */
export function markUserChatRead(messageId: string): boolean {
  const ctrlDoc = getOrCreateDocument(CTRL_ROOM);
  const chatMap = ctrlDoc.getMap(Y_MAP_CHAT);
  const target = chatMap.get(messageId) as ChatMessage | undefined;
  if (target?.author !== "user") return false;
  stampUserChat([messageId], "read");
  return true;
}

/** A user chat message as `tandem_checkInbox` returns it. */
type InboxChatMessage = Omit<ChatMessage, "read" | "author">;

/** The user chat one poll returns, and what to stamp on it once committed. */
export interface UnreadChat {
  messages: InboxChatMessage[];
  /** Messages refused as malformed: not returned, not stamped. */
  dropped: number;
  /**
   * Their chat-map keys (#2358, the delivery-rounds PR, R2.2): a committed
   * poll that found a message refused closes its round. Only messages in the
   * caller's chat scope reach `admit`.
   */
  droppedKeys: string[];
  /**
   * Stamp the returned messages. Call only once the response validated.
   * Cursor-less polls stamp them `read`; a cursor poll stamps them
   * `delivered` only, since `read` waits for the acknowledgement
   * (`acknowledgeCursor`) — and `delivered` is what the editor's pickup row
   * reads as "your AI has it", so a Claude that works on a message for minutes
   * before polling again is not reported as never having picked it up.
   *
   * `excluded` (ownership on only, the chat owners PR, R4.4): keys this poll
   * returned on a document whose claim did not stand. They are neither
   * registered nor stamped, and a cursor poll retires the entries it created
   * for them, so each is back as it was before the poll.
   */
  commit: (excluded?: ReadonlySet<string>) => void;
  /**
   * Retire the chat entries this poll created (a cursor poll's pass assigns
   * them; a cursor-less one creates none before its commit), for a poll that
   * failed before its commit (ownership on only, R4.4). Entries other polls
   * made are left.
   */
  undo: () => void;
  /**
   * Take back what `commit` did (ownership on, R4.4: a throw after the chat
   * commit): the entries it or the pass created are retired, the entries it
   * acknowledged are unacknowledged, and the stamps it wrote are removed.
   */
  revert: () => void;
  /** Per returned key, its chat scope and the document it names (ownership on: R4.3, R4.4). */
  scopes: Map<
    string,
    { scope: ReturnType<PollScope["chatScopeOf"]>; documentId: string | undefined }
  >;
  /** Cursor polls: chat seqs the reader must keep owed (refused by `admit`). */
  held: Set<number>;
  /** Cursor polls: the hand-out token the next cursor carries (`recordHandOut`). */
  handOut?: number;
  /** The ids of returned messages whose ROW KEY was owed to Claude when the
   *  last local period began (#1123 A2, R2.4), keyed on the map key the set
   *  holds, never the client-written `id`. */
  owedAtSwitch: string[];
}

/**
 * A stored user chat message as the inbox returns it, admitted against the
 * SDK's own chat schema — or null (logged) when the record is malformed. Shared
 * by both chat collectors so the two contracts return one shape.
 */
function admitChatItem(msg: Partial<ChatMessage>): InboxChatMessage | null {
  const item = {
    id: msg.id,
    text: msg.text,
    timestamp: msg.timestamp,
    ...(msg.documentId ? { documentId: msg.documentId } : {}),
    ...(msg.anchor ? { anchor: msg.anchor } : {}),
    ...(msg.replyTo ? { replyTo: msg.replyTo } : {}),
  };
  const checked = inboxChatMessageSchema.safeParse(item);
  // The parse's output, never `item`: a stray key in a stored `anchor` would
  // otherwise make a validating client reject the whole response (#2465; see
  // the document buckets' `admit`). The cast restores the branded offsets
  // the schema's plain numbers drop; the values are the stored ones.
  if (checked.success) return checked.data as InboxChatMessage;
  logInboxDrop("chat", "chat message", item, checked.error.issues);
  return null;
}

/**
 * Stamp `read: true` (or `delivered: true`) on each of `keys` in ONE `withMcp`
 * transaction, each against the LIVE value: re-read rather than spread from a
 * copy collected earlier, so the stamp writes back exactly what is stored now,
 * and only while it is still an unread user message (not already carrying a
 * `delivered` stamp, for that one). Nothing to stamp opens no transaction, so a
 * repeat poll writes nothing.
 */
export function stampUserChat(keys: readonly string[], stamp: "read" | "delivered"): string[] {
  if (keys.length === 0) return [];
  const ctrlDoc = getOrCreateDocument(CTRL_ROOM);
  const chatMap = ctrlDoc.getMap(Y_MAP_CHAT);
  const due = keys.filter((key) => {
    const live = chatMap.get(key);
    if (typeof live !== "object" || live === null) return false;
    const msg = live as ChatMessage;
    return msg.author === "user" && !msg.read && (stamp === "read" || msg.delivered !== true);
  });
  if (due.length === 0) return [];
  withMcp(ctrlDoc, () => {
    for (const key of due) {
      const msg = chatMap.get(key) as ChatMessage;
      chatMap.set(key, stamp === "read" ? { ...msg, read: true } : { ...msg, delivered: true });
    }
  });
  return due;
}

/**
 * Take back a stamp this poll made (ownership on, the chat owners PR, R4.4: a
 * poll that threw after its chat commit): each of `keys` loses the `read` or
 * `delivered` this poll wrote, in one server-origin transaction. Only
 * re-owes.
 */
function unstampUserChat(keys: readonly string[], stamp: "read" | "delivered"): void {
  if (keys.length === 0) return;
  const ctrlDoc = getOrCreateDocument(CTRL_ROOM);
  const chatMap = ctrlDoc.getMap(Y_MAP_CHAT);
  withInternal(ctrlDoc, () => {
    for (const key of keys) {
      const live = chatMap.get(key);
      if (typeof live !== "object" || live === null) continue;
      const { delivered: _delivered, ...rest } = live as ChatMessage;
      chatMap.set(key, stamp === "read" ? { ...(live as ChatMessage), read: false } : rest);
    }
  });
}

/** Chat keys in hand-out order: oldest message first, ties by id. */
function inTimestampOrder(chatMap: Y.Map<unknown>, keys: readonly string[]): string[] {
  const at = (key: string) => {
    const ts = (chatMap.get(key) as Partial<ChatMessage> | undefined)?.timestamp;
    return typeof ts === "number" ? ts : 0;
  };
  return [...keys].sort((a, b) => at(a) - at(b) || (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Collect the unread user chat from CTRL_ROOM WITHOUT stamping it (PR #2225
 * review): the stamp waits until the whole response validates.
 *
 * Each message is admitted against the SDK's own chat schema, as the document
 * items are. The chat map is client-writable, and one malformed entry used to
 * fail the WHOLE response — every document's items with it — after this loop
 * had already marked the healthy messages read. A refused message is neither
 * returned nor stamped, so it stays unread; it does not set `hasNew`, and the
 * summary counts it.
 */
export function collectUnreadChat(poll: PollScope): UnreadChat {
  const chatMap = getOrCreateDocument(CTRL_ROOM).getMap(Y_MAP_CHAT);
  const owedAtSwitch: string[] = [];
  const messages: InboxChatMessage[] = [];
  const keys: string[] = [];
  const scopes: UnreadChat["scopes"] = new Map();
  const committed = {
    created: [] as RegistryEntry[],
    acked: [] as RegistryEntry[],
    stamped: [] as string[],
  };
  let dropped = 0;
  const droppedKeys: string[] = [];
  // Ownership on (the posts PR, R3.5; design §6.4: the cursor-less path
  // "gains the check it lacks today"): a handled message is never handed,
  // even unread. While ownership is off, master's path: no check here.
  const handled = poll.scoped ? settledChatIds(chatMap) : undefined;

  chatMap.forEach((value, key) => {
    if (typeof value !== "object" || value === null) return;
    const msg = value as Partial<ChatMessage>;
    if (msg.author !== "user" || msg.read) return;
    if (handled?.has(key)) return;
    // Local-period chat is never handed to Claude (#1123 A2): skipped before
    // `admit`, so it is neither returned, stamped nor counted.
    if (isLocalPeriodChat(key)) return;
    // Ownership (the chat owners PR, R4.1): only what this caller owns or
    // may take now. Every message reads "owns" while ownership is off.
    const documentId = chatDocumentOf(msg);
    const scope = poll.chatScopeOf(key, documentId);
    if (scope === "neither") return;
    const item = admitChatItem(msg);
    if (!item) {
      dropped += 1;
      droppedKeys.push(key);
      return;
    }
    messages.push(item);
    keys.push(key);
    scopes.set(key, { scope, documentId });
    if (wasOwedAtSwitch(key)) owedAtSwitch.push(item.id);
  });

  return {
    messages,
    dropped,
    droppedKeys,
    owedAtSwitch,
    held: new Set(),
    scopes,
    commit: (excluded) => {
      chatCommitFaultForTests?.();
      const due = excluded ? keys.filter((key) => !excluded.has(key)) : keys;
      if (due.length === 0) return;
      // Registered as returned and acknowledged, like the document items a
      // cursor-less poll commits (`teeLegacyCommit`): a cursor reader whose
      // mark is below them is still handed them. Oldest first, so seq order
      // is hand-out order (`answeredChatIds` relies on it).
      for (const key of inTimestampOrder(chatMap, due)) {
        const known = deliveryRegistry.lookup("c", key, 0);
        const entry = known ?? deliveryRegistry.assign("c", CHAT_SCOPE, key, 0);
        if (!known) committed.created.push(entry);
        else if (!known.acked) committed.acked.push(known);
        deliveryRegistry.markAcked(entry);
      }
      committed.stamped = stampUserChat(due, "read");
    },
    undo: () => {},
    revert: () => {
      for (const entry of committed.created) deliveryRegistry.retire(entry);
      for (const entry of committed.acked) deliveryRegistry.unacknowledge(entry);
      unstampUserChat(committed.stamped, "read");
    },
  };
}

/** A document id as `docIdFromPath` makes them (never CTRL_ROOM): anything else in a row names no document. */
const CHAT_DOCUMENT_ID = /^[A-Za-z0-9-]{1,256}$/;

/**
 * The document a user chat row names, for ownership (the chat owners PR): its
 * client-written `documentId` only when it has a document id's shape, else
 * none, so an arbitrary string never reaches a refusal or a reply row.
 */
export function chatDocumentOf(msg: Partial<ChatMessage>): string | undefined {
  const id = msg.documentId;
  return typeof id === "string" && CHAT_DOCUMENT_ID.test(id) ? id : undefined;
}

/** A user chat message some model provably received, with its place in the hand-out order. */
interface ReceivedChat {
  key: string;
  seq: number;
  timestamp: number;
}

/**
 * User chat some model provably RECEIVED — its registry entry is `received`: a
 * cursor reader that was handed it passed back the cursor from that very
 * response (`confirmHandOut`). Nothing weaker counts, because each would let a
 * reply to the batch's latest message, from a session that got only that one by
 * push, settle an earlier message no model ever had:
 *  - `delivered`, stamped when a response validates, not when it arrives;
 *  - `acked` / `read` from a cursor-less return, whose response may be lost;
 *  - `acked` from a cursor acknowledgement alone, since a fresh reader's mark
 *    passes entries it skipped as already acknowledged or read.
 * After a restart the registry is empty, so a persisted stamp counts for nothing.
 */
export function receivedChat(chatMap: Y.Map<unknown>): ReceivedChat[] {
  const out: ReceivedChat[] = [];
  chatMap.forEach((value, key) => {
    if (typeof value !== "object" || value === null) return;
    const msg = value as Partial<ChatMessage>;
    if (msg.author !== "user" || typeof msg.timestamp !== "number") return;
    const entry = deliveryRegistry.lookup("c", key, 0);
    if (entry?.received) out.push({ key, seq: entry.seq, timestamp: msg.timestamp });
  });
  return out;
}

/**
 * Every user chat message a real-Claude reply naming `target` answers: the
 * target itself, plus — because `CHAT_ACK_DIRECTIVE` tells Claude to reply only
 * to the LATEST of a batch — every user message handed out at or before the
 * target's own hand-out (seq at or below its seq; seqs are assigned oldest
 * first within a poll), no newer than it, that some model provably received
 * (`receivedChat`). Any other earlier message stays owed: if the answering
 * session never polls again it is re-delivered — a duplicate, never a loss. A
 * target with no registry entry (pushed, never polled) answers only itself.
 *
 * Takes every target at once: a received message is answered when SOME target
 * is at or above it on both seq and timestamp, so one sweep in descending seq
 * order, tracking the newest timestamp among the targets passed so far, answers
 * all of them in O((targets + received) log) rather than targets × received.
 */
function answeredBy(
  chatMap: Y.Map<unknown>,
  targets: ReadonlySet<string>,
  received: readonly ReceivedChat[],
): Set<string> {
  const answered = new Set(targets);
  const bounds: Array<{ seq: number; timestamp: number }> = [];
  for (const target of targets) {
    const entry = deliveryRegistry.lookup("c", target, 0);
    const ts = (chatMap.get(target) as Partial<ChatMessage> | undefined)?.timestamp;
    if (entry && typeof ts === "number") bounds.push({ seq: entry.seq, timestamp: ts });
  }
  if (bounds.length === 0) return answered;
  bounds.sort((a, b) => b.seq - a.seq);
  let next = 0;
  let newest = Number.NEGATIVE_INFINITY;
  for (const h of [...received].sort((a, b) => b.seq - a.seq)) {
    for (let bound = bounds[next]; bound && bound.seq >= h.seq; bound = bounds[++next]) {
      newest = Math.max(newest, bound.timestamp);
    }
    if (h.timestamp <= newest) answered.add(h.key);
  }
  return answered;
}

/**
 * The ids of user chat messages real Claude has already answered with a
 * `tandem_reply` (or channel reply) naming them, or a later message of the same
 * batch, in `replyTo` ({@link answeredBy}). A row carrying `agentIdentity` is
 * the local-model collaborator's, not Claude's, and answers nothing here —
 * consistent with `markUserChatRead`, which it never calls. Nor does a
 * `chatNotice` row (#1123): it says the local model could not answer, which is
 * the opposite of an answer.
 */
function answeredChatIds(chatMap: Y.Map<unknown>): Set<string> {
  const targets = new Set<string>();
  chatMap.forEach((value) => {
    if (typeof value !== "object" || value === null) return;
    const msg = value as Partial<ChatMessage>;
    if (
      msg.author === "claude" &&
      msg.agentIdentity === undefined &&
      msg.chatNotice === undefined &&
      typeof msg.replyTo === "string"
    ) {
      targets.add(msg.replyTo);
    }
  });
  if (targets.size === 0) return targets;
  return answeredBy(chatMap, targets, receivedChat(chatMap));
}

/**
 * The user chat rows owed to Claude right now, for the owed-at-switch set
 * (#1123 A2's ruling): every user row that is not local-period chat and that
 * no Claude row answers (`answeredChatIds`). Synchronous; read in the switch's
 * own listener.
 */
export function unansweredUserChatKeys(): string[] {
  const chatMap = getOrCreateDocument(CTRL_ROOM).getMap(Y_MAP_CHAT);
  // Ownership on (the posts PR, R3.2): the same rule the inbox and every
  // ownership decision use. Off, master's.
  const answered =
    inboxOwnership.chatRule() === "settles" ? settledChatIds(chatMap) : answeredChatIds(chatMap);
  const keys: string[] = [];
  chatMap.forEach((value, key) => {
    if (typeof value !== "object" || value === null) return;
    if ((value as Partial<ChatMessage>).author !== "user") return;
    if (answered.has(key) || isLocalPeriodChat(key)) return;
    keys.push(key);
  });
  return keys;
}

/**
 * A cursor poll's chat (#2064, #2294): every user message this reader is owed
 * and nobody has answered yet — whether or not it is stamped read.
 *
 * Owed means: never returned to anybody and unread; or returned (to anybody)
 * above this reader's chat mark; or held for it. A fresh reader is owed what is
 * still unread. A message another reader acknowledged is read, but still owed
 * to a reader whose mark is below it — B's acknowledgement hides nothing from
 * A. A message real Claude answered (`replyTo`) is skipped for every reader,
 * which keeps chat answered once across concurrent sessions.
 *
 * Nothing is stamped here: `read: true` moves behind the acknowledgement, and
 * `delivered: true` waits for `commit`, once the response has validated.
 */
export function collectCursorChat(view: ScopeView, poll: PollScope): UnreadChat {
  const chatMap = getOrCreateDocument(CTRL_ROOM).getMap(Y_MAP_CHAT);
  // Ownership on (the posts PR, R3.1, R3.2): the rule without the global
  // received-sweep. Off, master's `answeredChatIds`.
  const answered = poll.scoped ? settledChatIds(chatMap) : answeredChatIds(chatMap);
  const owedKeys: string[] = [];
  const scopes: UnreadChat["scopes"] = new Map();

  chatMap.forEach((value, key) => {
    if (typeof value !== "object" || value === null) return;
    const msg = value as Partial<ChatMessage>;
    if (msg.author !== "user" || answered.has(key)) return;
    if (isLocalPeriodChat(key)) return; // #1123 A2 — see `collectUnreadChat`
    // Ownership (the chat owners PR, R4.1), as in `collectUnreadChat`.
    const documentId = chatDocumentOf(msg);
    const scope = poll.chatScopeOf(key, documentId);
    if (scope === "neither") return;
    scopes.set(key, { scope, documentId });
    const entry = deliveryRegistry.lookup("c", key, 0);
    const owed = entry
      ? view.mark === null
        ? !msg.read || view.held.has(entry.seq)
        : !seenBy(view, entry)
      : !msg.read;
    if (owed) owedKeys.push(key);
  });

  // Oldest first, so a batch's seqs follow its messages' order and a reply to
  // the latest answers the rest (`answeredBy`).
  const messages: InboxChatMessage[] = [];
  const keys: string[] = [];
  const owedAtSwitch: string[] = [];
  const held = new Set<number>();
  let dropped = 0;
  const droppedKeys: string[] = [];
  const seqs: number[] = [];
  /** Entries this pass created (lookup before assign), for the undo (R4.4). */
  const created = new Map<string, RegistryEntry>();
  for (const key of inTimestampOrder(chatMap, owedKeys)) {
    const item = admitChatItem(chatMap.get(key) as Partial<ChatMessage>);
    if (!item) {
      dropped += 1;
      droppedKeys.push(key);
      const entry = deliveryRegistry.lookup("c", key, 0);
      if (entry) held.add(entry.seq);
      continue;
    }
    messages.push(item);
    keys.push(key);
    if (wasOwedAtSwitch(key)) owedAtSwitch.push(item.id);
    const known = deliveryRegistry.lookup("c", key, 0);
    const entry = known ?? deliveryRegistry.assign("c", CHAT_SCOPE, key, 0);
    if (!known) created.set(key, entry);
    seqs.push(entry.seq);
  }
  const handOut = deliveryRegistry.recordHandOut(seqs);
  const returned = new Set(keys);
  for (const key of [...scopes.keys()]) if (!returned.has(key)) scopes.delete(key);
  let stamped: string[] = [];

  return {
    messages,
    dropped,
    droppedKeys,
    owedAtSwitch,
    held,
    scopes,
    ...(handOut !== undefined ? { handOut } : {}),
    commit: (excluded) => {
      chatCommitFaultForTests?.();
      if (!excluded || excluded.size === 0) {
        stamped = stampUserChat(keys, "delivered");
        return;
      }
      for (const key of excluded) {
        const entry = created.get(key);
        if (entry) deliveryRegistry.retire(entry);
      }
      stamped = stampUserChat(
        keys.filter((key) => !excluded.has(key)),
        "delivered",
      );
    },
    undo: () => {
      for (const entry of created.values()) deliveryRegistry.retire(entry);
    },
    revert: () => {
      for (const entry of created.values()) deliveryRegistry.retire(entry);
      unstampUserChat(stamped, "delivered");
    },
  };
}
