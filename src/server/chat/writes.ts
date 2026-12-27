import * as Y from "yjs";
import { CTRL_ROOM, Y_MAP_CHAT, Y_MAP_CHAT_STREAM } from "../../shared/constants.js";
import { withInternal, withMcp } from "../../shared/origins.js";
import type {
  AgentIdentity,
  ChatMessage,
  ChatNoticeKind,
  ClientAttribution,
} from "../../shared/types.js";
import { generateMessageId } from "../../shared/utils.js";
import { clearStreamStaleness, noteStreamSidecar } from "../chat-stream-staleness.js";
import { type AiRefusal, aiRefusal } from "../license/ai-refusal.js";
import { getOrCreateDocument } from "../yjs/provider.js";

/**
 * Every write of an AI-authored row to CTRL_ROOM's chat map: the append, the
 * token stream and its fold, the removal of a local-model row, and the seam
 * that tells the supervisor a `tandem_reply` landed. Nothing here reads the
 * inbox; stamping a user message read stays with the inbox (`mcp/awareness.ts`).
 */

/** What `appendClaudeChatMessage` returns: the new message id, or the licence refusal. */
export type ClaudeChatAppend = { ok: true; id: string } | { ok: false; refusal: AiRefusal };

/**
 * Listeners told whenever a Claude Code session's `tandem_reply` lands a chat
 * message (#2197): how the launcher supervisor learns its one-time greeting
 * reached the chat. Two `tandem_reply` tools reach here — the MCP tool (`mcp/awareness.ts`),
 * and the channel shim's, through `/api/channel-reply` (the shim ships in the
 * plugin, so Tandem's own Claude can hold both). The local-model collaborator
 * also appends Claude chat but never notifies: it is not Tandem's Claude. The
 * listener gets the caller's `X-Claude-Session-Id` (undefined when the
 * transport sends none) and no content, so the supervisor can tell its own
 * child from another session. A seam rather than an import, because the
 * supervisor must not reach the MCP layer; `index.ts` wires the two. A
 * throwing listener is logged and never fails the reply.
 */
type TandemReplyListener = (sessionId: string | undefined, bound?: boolean) => void;
const tandemReplyListeners = new Set<TandemReplyListener>();

export function onTandemReply(cb: TandemReplyListener): () => void {
  tandemReplyListeners.add(cb);
  return () => tandemReplyListeners.delete(cb);
}

/**
 * `bound` is the greeting's transport fact (#2358 PR 3b-2c;
 * `greetingTransportBound`): passed only while ownership is on, so a dark
 * listener is called exactly as before, with the session id alone.
 */
export function notifyTandemReply(sessionId: string | undefined, bound?: boolean): void {
  for (const cb of tandemReplyListeners) {
    try {
      if (bound === undefined) cb(sessionId);
      else cb(sessionId, bound);
    } catch (err) {
      console.error("[Tandem] A chat listener failed:", err);
    }
  }
}

/**
 * Append an AI-authored chat message to CTRL_ROOM's chat map. The single write path:
 * `tandem_reply`, `/api/channel-reply`, the local-model collaborator and the
 * local-period switch-back line. Tagged `withMcp` + `author:"claude"`.
 * Licence admission point (#1521): refused before Y.Doc access when unlicensed.
 */
export function appendClaudeChatMessage(
  text: string,
  opts: {
    documentId?: string;
    replyTo?: string;
    agentIdentity?: AgentIdentity;
    clientAttribution?: ClientAttribution;
    inProgress?: boolean;
    greeting?: boolean;
    chatNotice?: ChatNoticeKind;
  } = {},
): ClaudeChatAppend {
  const refusal = aiRefusal();
  if (refusal) return { ok: false, refusal };
  const ctrlDoc = getOrCreateDocument(CTRL_ROOM);
  const chatMap = ctrlDoc.getMap(Y_MAP_CHAT);
  const id = generateMessageId();
  const msg: ChatMessage = {
    id,
    author: "claude",
    text,
    timestamp: Date.now(),
    ...(opts.documentId ? { documentId: opts.documentId } : {}),
    ...(opts.replyTo ? { replyTo: opts.replyTo } : {}),
    ...(opts.agentIdentity ? { agentIdentity: opts.agentIdentity } : {}),
    ...(opts.clientAttribution ? { clientAttribution: opts.clientAttribution } : {}),
    ...(opts.inProgress === true ? { inProgress: true as const } : {}),
    ...(opts.greeting === true ? { greeting: true as const } : {}),
    ...(opts.chatNotice ? { chatNotice: opts.chatNotice } : {}),
    read: true,
  };
  withMcp(ctrlDoc, () => chatMap.set(id, msg));
  return { ok: true, id };
}

/** Shown to Claude when a `replyTo` named no user chat message. */
export const REPLY_TO_UNMATCHED_WARNING =
  "replyTo did not match any user chat message, so the editor cannot tie this reply to " +
  "the message it answers. Pass the `id` from tandem_checkInbox's chatMessages (or a " +
  "channel event's message_id).";

/**
 * Stream the text of an existing Claude-authored chat message, for the
 * local-model collaborator's token streaming (#1123 M1.2, #1340). `text` is
 * always the FULL text so far; the write is the minimal diff-splice into a
 * per-message `Y.Text` in the `chatStream` sidecar map — pure append in the
 * common case — so a stream of final length L costs O(L) update bytes on the
 * wire instead of the old whole-value re-`set`'s O(L²). (Per-flush CPU is
 * still O(current length) — `toString()` + the prefix scan — bounded by the
 * producer's cap; the linearity claim is a WIRE claim.)
 *
 * While the sidecar entry exists it is AUTHORITATIVE over the chat row's
 * `text` — the row is deliberately stale mid-stream and readers compose (see
 * `Y_MAP_CHAT_STREAM` in shared/constants.ts). Callers MUST end the stream
 * with {@link finalizeClaudeChatMessage}, which folds the text back into the
 * row; the chat row itself is untouched here, so `id`, `author`, `timestamp`
 * (deliberately never re-stamped: ChatPanel sorts by timestamp), `read`,
 * `documentId`, `replyTo` and `agentIdentity` ride through streaming verbatim.
 *
 * No-op when the chat row is absent (doc closed / message GC'd / chat cleared
 * mid-stream) — and in that case any orphan sidecar entry is deleted, so a
 * `DELETE /api/chat` racing an in-flight stream converges instead of leaving
 * an erased message's `Y.Text` behind.
 *
 * The splice point is clamped to a code-point boundary: `Y.Text` splices at a
 * UTF-16 offset inside a surrogate pair make Yjs substitute U+FFFD on both
 * sides of the split — permanently. Never remove the clamp.
 */
export function updateClaudeChatMessage(id: string, text: string): void {
  const ctrlDoc = getOrCreateDocument(CTRL_ROOM);
  const chatMap = ctrlDoc.getMap(Y_MAP_CHAT);
  const streamMap = ctrlDoc.getMap(Y_MAP_CHAT_STREAM);
  const existing = chatMap.get(id) as ChatMessage | undefined;
  if (!existing) {
    if (streamMap.has(id)) {
      // Convergence cleanup after `DELETE /api/chat` raced a flush, not a
      // Claude-authored chat write — `withInternal`'s documented
      // "cleanup-after-failure" case (Critical Rule 2: the helper IS the
      // contract, and `audit:origins` reads it as a census of intent).
      withInternal(ctrlDoc, () => streamMap.delete(id));
      clearStreamStaleness(id);
    }
    return;
  }

  const entry = streamMap.get(id);
  const yText = entry instanceof Y.Text ? entry : null;
  const current = yText ? yText.toString() : "";
  // Covers both "unchanged text" and "no sidecar yet + empty text": no ops,
  // no empty broadcast, and never an empty-but-authoritative sidecar entry.
  if (current === text) return;
  // No sidecar and the row already holds exactly this text (a flushFinal
  // re-sending what the minting append committed): minting a sidecar just to
  // fold it back would cost two O(L) writes for nothing.
  if (!yText && text === existing.text) return;

  // Seed only. The age CHECK runs from `foldChatStream`'s sweep, which
  // enumerates live entries regardless of producer activity — the abandoned
  // producer this tripwire exists for stops calling this function entirely.
  noteStreamSidecar(id);

  withMcp(ctrlDoc, () => {
    let target = yText;
    if (!target) {
      target = new Y.Text();
      // Attach BEFORE populate: a detached Y.Text reverses segment order
      // (docs/gotchas.md, Y.js section). `set` integrates it in this txn.
      streamMap.set(id, target);
    }
    // Longest common prefix of the flushed text vs the new full text.
    let p = 0;
    const max = Math.min(current.length, text.length);
    while (p < max && current.charCodeAt(p) === text.charCodeAt(p)) p++;
    // Never split a surrogate pair: if the prefix ends on a high surrogate,
    // back off. A LOOP, not a single step — malformed input can carry a run of
    // consecutive unpaired high surrogates, and backing off exactly one unit
    // still lands the splice on a high surrogate ("\uD83D\uD83Dx" against a
    // "\uD83D…" prefix). The condition stays a bare `p > 0`: adding
    // `p < text.length` corrupts the `p === text.length` pure-shrink case.
    // (current[0..p-1] === text[0..p-1] and p <= min(length), so
    // charCodeAt(p-1) is in-bounds on both strings.)
    while (p > 0) {
      const c = text.charCodeAt(p - 1);
      if (c >= 0xd800 && c <= 0xdbff) p--;
      else break;
    }
    if (current.length > p) target.delete(p, current.length - p);
    if (text.length > p) target.insert(p, text.slice(p));
  });
}

/**
 * End a streamed chat message (#1340): fold the sidecar `Y.Text` back into the
 * plain chat row (`{...existing, text}` — one `update`-action re-`set`, which
 * the ctrl-chat observer drops at both the `mcp` origin gate and the
 * `action !== "add"` gate) and delete the sidecar entry. Idempotent — no-op
 * when no sidecar entry exists. If the chat row was deleted mid-stream (chat
 * cleared), the sidecar entry is deleted WITHOUT re-creating the row: the user
 * erased that message, and finalize must not resurrect it.
 *
 * Deliberately NOT ownership-gated by callers: it appends no new content, only
 * folds already-committed CRDT state, so even a superseded/aborted stream must
 * finalize or its sidecar entry (and its authority over the row) leaks.
 */
export function finalizeClaudeChatMessage(id: string): void {
  const ctrlDoc = getOrCreateDocument(CTRL_ROOM);
  const chatMap = ctrlDoc.getMap(Y_MAP_CHAT);
  const streamMap = ctrlDoc.getMap(Y_MAP_CHAT_STREAM);
  const entry = streamMap.get(id);
  // Unconditional: the sidecar entry may already be gone (clearCtrlChatDurably
  // deletes live entries directly), but the staleness ledger is module state
  // only this function retires.
  clearStreamStaleness(id);
  if (entry === undefined) return;
  withMcp(ctrlDoc, () => {
    const existing = chatMap.get(id) as ChatMessage | undefined;
    // `length > 0`: an EMPTY sidecar `Y.Text` is malformed state, not a
    // streamed empty reply (the update path returns before minting one). Folding
    // it would blank a chat row that holds real text; falling through to the
    // unconditional delete drops the sidecar and keeps the row.
    if (existing && entry instanceof Y.Text && entry.length > 0) {
      chatMap.set(id, { ...existing, text: entry.toString() });
    }
    streamMap.delete(id);
  });
}

/**
 * Remove a streamed reply row the local-model collaborator wrote (#1123 part
 * C, Ruling C-1): only where a toast says the run stopped without replying or
 * that its reply was not delivered, so no row contradicts it. Deletes the
 * `Y_MAP_CHAT_STREAM` sidecar entry and the chat row in one `withMcp` write
 * (one update, or part of the caller's), and retires the staleness ledger
 * entry. Only a local-model reply row is removed; a missing row (chat cleared
 * mid-run) is left missing and nothing is re-created. Returns false, writing
 * nothing, when the id names a row that is not a local-model reply. Not an append, so it is
 * not an AI-surface admission point: it removes what an admitted run wrote.
 */
export function removeClaudeChatMessage(id: string): boolean {
  const ctrlDoc = getOrCreateDocument(CTRL_ROOM);
  const chatMap = ctrlDoc.getMap(Y_MAP_CHAT);
  const streamMap = ctrlDoc.getMap(Y_MAP_CHAT_STREAM);
  clearStreamStaleness(id);
  const existing = chatMap.get(id) as ChatMessage | undefined;
  // A local-model row only (it carries `agentIdentity`): never Claude's own
  // `tandem_reply`, never a notice.
  const removeRow =
    existing?.author === "claude" &&
    existing.agentIdentity !== undefined &&
    existing.chatNotice === undefined;
  // Not this run's kind of row: touch nothing, and say so, so the caller can
  // fold the sidecar it skipped folding instead of losing the streamed text.
  if (!removeRow && existing !== undefined) return false;
  if (!removeRow && !streamMap.has(id)) return true;
  // `withMcp` for the sidecar-only case too (the row was cleared mid-run):
  // it is the same act, removing what this run streamed, and it runs inside
  // the collaborator's own `withMcp` transaction anyway.
  withMcp(ctrlDoc, () => {
    if (streamMap.has(id)) streamMap.delete(id);
    if (removeRow) chatMap.delete(id);
  });
  return true;
}
