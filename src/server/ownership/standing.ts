/**
 * Reading where a session stands: a document's entry, the caller's standing on a document or a
 * chat message, change notices, and a write's claim being opened.
 *
 * One layer of `src/server/ownership/` (the list is in `types.ts`): it imports only layers
 * above it.
 */
import { crossBasename } from "../../shared/cross-basename.js";
import { claudeIdKey } from "../mcp/transport-registry.js";
import { ownershipEnabled } from "../ownership-flag.js";
import { docOpBusySince, docOpWaitLimitMs } from "../sessions/doc-op-queue.js";
import {
  type ChatRefusalWhy,
  type ChatReplyRefusal,
  chatReplyRefusal,
  type LossCause,
  type PostRefusalInput,
  type PostRefusalReason,
  postRefusal,
} from "../sessions/ownership-refusal.js";
import type {
  InboxChangeBatch,
  InboxChatCommit,
  InboxChatScope,
  InboxClaimOutcome,
  InboxDocumentScope,
  InboxPollScope,
  InboxScope,
  MessageStanding,
  PendingClaim,
  ReplyGate,
  WriteStanding,
} from "./decision-types.js";
import {
  chatSide,
  logLimited,
  noticeFaultForTests,
  ownChildCheck,
  ownSpawnSource,
} from "./seams.js";
import {
  carriedOver,
  chatAnswerer,
  displayKindOf,
  guardsTandem,
  isTandemPresent,
  lossByDoc,
  lossByMessage,
  ownerByDoc,
  ownerByMessage,
  pendingClaims,
  records,
} from "./state.js";
import {
  type ChangeCause,
  type ChangeNotice,
  type ChatMessageFacts,
  type HolderView,
  MAX_CHANGE_NOTICES,
  type OwnerRecord,
  type OwnershipChangeCause,
  type OwnershipEntry,
  type OwnershipRefusal,
  TANDEM_OWNER_ID,
} from "./types.js";

/**
 * The greeting's transport fact (#2358 PR 3b-2c; ownership design §7.3):
 * whether a `tandem_reply` arrived on a transport bound to Tandem's Claude's
 * current run. Undefined while ownership is off, so the greeting classifier
 * keeps keying on the reply's session id, as on master. Flag on it is true
 * only for an MCP caller on the `tandem` record, which rule 0 gives a
 * transport only once its bind to the current spawn is confirmed, and which a
 * spawn's teardown takes back from its bound transports
 * (`noteOwnSpawnEnded`); a reply's session id never counts. A
 * `/api/channel-reply` reply (`"channel"`) has no transport and is never the
 * greeting. Writes nothing.
 */
export function greetingTransportBound(
  caller: { readonly ownerId?: string } | "channel",
): boolean | undefined {
  if (!ownershipEnabled()) return undefined;
  return caller !== "channel" && caller.ownerId === TANDEM_OWNER_ID;
}

/**
 * Which loss, if any, a change of owner records on the previous owner.
 * `nextOwnerId` is undefined for a change to unowned, which records a loss
 * only for a Release (#2358 PR 5a; ownership design §5.3: "This makes Release
 * last while Tandem's Claude is not present"). A take and a take-back always
 * name their next owner.
 */
export function lossCauseOf(
  cause: OwnershipChangeCause,
  nextOwnerId: string | undefined,
): LossCause | undefined {
  if (cause === "release") return "released";
  if (cause === "assign") return "assigned";
  if (nextOwnerId === undefined) return undefined;
  if (cause === "take-back") return "taken back";
  if (cause === "take") return nextOwnerId === TANDEM_OWNER_ID ? "taken back" : "taken";
  return undefined;
}

/**
 * The cause word an ownership change gives the record it reaches, or
 * undefined when it gives none: a gain by Tandem's Claude (its record is
 * never told: `noticeRecord`), a cause with no word yet (`user-open`,
 * `presence`), the clearing of a stale entry (its record is gone), or a
 * combination no path makes (a claim never moves a document away from an
 * existing record). A loss whose loss record is `taken back`
 * (`lossCauseOf`: a take-back, or Tandem's Claude's own `tandem_open`) has
 * its own word (#2358 PR 3b-2b4c). Release and Assign (#2358 PR 5a) have
 * theirs: a Release is told only as "it was released", never that the user
 * chose it (ownership design §11.3). Undefined queues nothing, so no word
 * outside the schema can be queued.
 */
function changeCauseOf(
  cause: OwnershipChangeCause,
  change: "gained" | "lost",
  nextOwnerId: string | undefined,
): ChangeCause | undefined {
  if (change === "gained") {
    if (cause === "claim") return "your write claimed it";
    if (cause === "poll-claim") return "a poll of yours claimed it";
    if (cause === "reply-claim") return "a chat reply of yours claimed it";
    if (cause === "post-claim") return "a chat post of yours claimed it";
    if (cause === "take") return "you opened or created it";
    if (cause === "assign") return "it was assigned to this session";
    return undefined;
  }
  if (cause === "release") return "it was released";
  if (cause === "assign") return "it was assigned to another session";
  if (nextOwnerId !== undefined && lossCauseOf(cause, nextOwnerId) === "taken back") {
    return "Tandem's Claude took it back";
  }
  if (cause === "take") return "another session took it";
  if (cause === "lapse") return "Tandem stopped counting this session as attached";
  return undefined;
}

/** Fixed text: nothing from the error, no record and no document. */
export const NOTICES_FAILED =
  "[ownership] a document changed hands but its change notice could not be queued; the change stands";

/** The record a notice may reach: one that exists and is not Tandem's Claude (PR 3b-2's). */
function noticeRecord(ownerId: string | undefined): OwnerRecord | undefined {
  const record = ownerId === undefined ? undefined : records.get(ownerId);
  return record && record.recordKind !== "tandem" ? record : undefined;
}

/** Append a notice to a record's queue, dropping the oldest past the cap. */
function pushNotice(record: OwnerRecord, notice: ChangeNotice): void {
  const queue = record.changeNotices ?? [];
  queue.push(notice);
  if (queue.length > MAX_CHANGE_NOTICES) queue.splice(0, queue.length - MAX_CHANGE_NOTICES);
  record.changeNotices = queue;
}

/** Step 3 of the composite (see `setDocOwner`). Never throws. */
export function queueChangeNotices(
  documentId: string,
  previousId: string | undefined,
  nextId: string | undefined,
  cause: OwnershipChangeCause,
): void {
  try {
    noticeFaultForTests?.("change", documentId);
    for (const [ownerId, change] of [
      [previousId, "lost"],
      [nextId, "gained"],
    ] as const) {
      const record = noticeRecord(ownerId);
      const word = changeCauseOf(cause, change, nextId);
      if (record && word !== undefined) pushNotice(record, { documentId, change, cause: word });
    }
  } catch {
    logLimited("notices-failed", NOTICES_FAILED);
  }
}

/** The tab close's notice for the record that held the document. Never throws. */
export function queueCloseNotice(
  documentId: string,
  heldBy: string,
  filePath: string | undefined,
): void {
  try {
    noticeFaultForTests?.("close", documentId);
    const record = noticeRecord(heldBy);
    if (!record) return;
    const name = filePath === undefined ? "" : crossBasename(filePath);
    pushNotice(record, {
      documentId,
      change: "lost",
      cause: "its tab was closed",
      ...(name !== "" ? { closedName: name } : {}),
    });
  } catch {
    logLimited("notices-failed", NOTICES_FAILED);
  }
}

/**
 * The document's entry as a **reader** sees it: one whose record no longer
 * exists reads as unowned, and nothing is written. Clearing such an entry is
 * an ownership change (it runs the composite), so only the decisions made
 * inside the document's queue do it (`checkWrite`, `decideTake` and, since
 * PR 5a, the user's Release and Assign in `applyControl`, through
 * `liveEntry`); every read outside the queue comes through here.
 */
export function readEntry(documentId: string): OwnershipEntry | undefined {
  const entry = ownerByDoc.get(documentId);
  return entry && records.has(entry.ownerId) ? entry : undefined;
}

export function viewOf(ownerId: string): HolderView | null {
  const record = records.get(ownerId);
  return record ? { label: record.label, displayKind: displayKindOf(record) } : null;
}

/** The refusal for a document `callerId` does not hold, or undefined when it holds it or nobody does. */
export function refusalFor(
  documentId: string,
  callerId: string,
  entry: OwnershipEntry | undefined,
): OwnershipRefusal | undefined {
  if (entry?.ownerId === callerId) return undefined;
  const holder = entry ? viewOf(entry.ownerId) : null;
  // Before every other row: for such a record it replaces their copy (ownership design §5.3).
  if (guardsTandem(entry, callerId)) return { ok: false, reason: "unbound-child", holder };
  // "The first row wins" (ownership design §5.3): a caller that lost this document is told so
  // before it is told who holds it now. With no entry this row is reached only
  // by a Release: `setDocOwner` deletes the loss record on every change of
  // owner, going to unowned included, and records only `released` on one
  // (#2358 PR 5a; design §5.3: Release lasts while Tandem's Claude is not
  // present). `setLossForTests` reaches it too.
  const loss = lossByDoc.get(documentId);
  if (loss?.ownerId === callerId) return { ok: false, reason: "lost", cause: loss.cause, holder };
  if (!entry) return undefined;
  if (entry.kind === "claimed") return { ok: false, reason: "claimed", holder };
  if (entry.kind === "default") return { ok: false, reason: "default", holder };
  return { ok: false, reason: "held", holder };
}

/**
 * The one rule for who may write and who may claim (ownership design §4.2,
 * §5.1), **pure**: it reads the maps and writes nothing. The check at the top
 * of a write, the re-decision when the write's claim takes effect and the
 * inbox scope read all answer from it, so they cannot drift apart.
 */
export function standingOf(
  documentId: string,
  callerId: string,
  entry: OwnershipEntry | undefined,
): WriteStanding {
  if (entry?.ownerId === callerId) return { ok: true, holds: true };
  const refusal = refusalFor(documentId, callerId, entry);
  if (refusal) return refusal;
  const isTandem = callerId === TANDEM_OWNER_ID;
  if (isTandem && !isTandemPresent()) return { ok: false, reason: "not-present", holder: null };
  if (!isTandem && !records.has(callerId)) return { ok: true, holds: false, claim: null };
  return { ok: true, holds: false, claim: isTandem ? "default" : "claimed" };
}

/** Names no record: an owner id can be a bearer session id. */
export const CLAIM_NOT_APPLIED =
  "[ownership] a write landed but its claim of the document could not be applied; the document stays unowned";

/**
 * Note that a write which may claim `documentId` has started. The token is
 * invisible: until `settleWriteClaim` applies it the document reads as
 * unowned to everything. Inert (an unregistered token) while ownership is off.
 */
export function beginWriteClaim(documentId: string, callerId: string): PendingClaim {
  const pending: PendingClaim = { documentId, callerId };
  if (ownershipEnabled()) pendingClaims.add(pending);
  return pending;
}

/** Forget a pending claim whose write was refused without claiming, or threw. Changes nothing else. */
export function dropWriteClaim(pending: PendingClaim): void {
  pendingClaims.delete(pending);
}

/**
 * Where `callerId` stands on an **open** document for an inbox poll
 * (ownership design §6.2). The scope PR calls it through `inboxOwnership`
 * (`gates.ts`); `inboxScope` in `owned-op.ts` is its tool-side name.
 * **Pure**: a reader never changes ownership, so an entry whose record is
 * gone reads as unowned and is left alone.
 *
 * - `"holds"`: the caller's record holds it (decided before the queue, so a
 *   holder reads its document mid-write).
 * - `"may-claim"`: nobody holds it and a poll by the caller may claim it now —
 *   the caller has a record, holds no blocking loss for it, is not a
 *   Tandem's Claude that is not present, **and the document's operation queue
 *   is idle, or the operation running now started at least the queue's wait
 *   bound (`DOC_OP_WAIT_MS`, 20 s) before `now`** (the stuck-write release,
 *   Bryan 2026-11-12: a write that never settles must not hide a document from
 *   every session until restart). Measured from when the operation running
 *   now started, never from when the queue first became busy, so a run of
 *   healthy short operations is not released; a queue busy with no operation
 *   started yet (the microtask between two) reads as within the bound.
 * - `"neither"`: anything else, including a caller with no owner id or no
 *   record (PR 2a's ruling), and every caller while ownership is off.
 *
 * It cannot see whether the document is open (this module never imports the
 * registry): pass open documents only. A chat message that follows an open
 * document reads its answer here too (the chat owners PR, {@link messageStanding}).
 * The waiting decision asks it too, for Tandem's Claude while present, over
 * the open documents its seam names (#2358 PR 3b-2b1b-claimable,
 * `claimableByTandem`).
 */
export function inboxScopeOf(
  documentId: string,
  callerId: string | undefined,
  now: number = performance.now(),
): InboxScope {
  if (!ownershipEnabled() || callerId === undefined) return "neither";
  const standing = standingOf(documentId, callerId, readEntry(documentId));
  if (!standing.ok) return "neither";
  if (standing.holds) return "holds";
  if (standing.claim === null) return "neither";
  const since = docOpBusySince(documentId);
  if (since === undefined) return "may-claim";
  return since !== null && now - since >= docOpWaitLimitMs() ? "may-claim" : "neither";
}

export function messageStanding(
  key: string,
  facts: ChatMessageFacts,
  afterRelease?: { readonly lost: string | undefined },
): MessageStanding {
  if (facts.localPeriod) return { kind: "none" };
  // `afterRelease` (#2358 PR 5e): the standing a Release would leave, read
  // without the per-message owner and with the loss `applyMessageControl`
  // then leaves (`lost`: the owner it records the loss against, or undefined
  // for the stale backstop, which records none and so clears any), so the
  // published destination is the route's.
  const own = afterRelease === undefined ? ownerByMessage.get(key) : undefined;
  if (own && records.has(own.ownerId)) {
    return { kind: "owned", ownerId: own.ownerId, perMessage: true };
  }
  // A message's loss record (#2358 PR 5a-2; ownership design §10.2): where the
  // table would give the message back to the record it was released or
  // reassigned from, it is claimable per message by anyone else instead.
  const lost = afterRelease === undefined ? lossByMessage.get(key)?.ownerId : afterRelease.lost;
  if (facts.documentId !== undefined && facts.documentOpen) {
    const entry = readEntry(facts.documentId);
    if (entry) {
      if (entry.ownerId === lost) return { kind: "per-message" };
      return { kind: "owned", ownerId: entry.ownerId, perMessage: false };
    }
    return { kind: "with-document", documentId: facts.documentId };
  }
  if (isTandemPresent()) {
    if (lost === TANDEM_OWNER_ID) return { kind: "per-message" };
    return { kind: "owned", ownerId: TANDEM_OWNER_ID, perMessage: false };
  }
  return { kind: "per-message" };
}

/**
 * Whether `ownerId` is the record a standing loss on the message under `key`
 * names (#2358 PR 5a-2): the one its Release or Assign moved it away from,
 * which may not take it while it is claimable. Pure.
 */
export function lostMessage(key: string, ownerId: string | undefined): boolean {
  return ownerId !== undefined && lossByMessage.get(key)?.ownerId === ownerId;
}

/** Whether `callerId` may take a message that is claimable per message: a record, and not a Tandem's Claude that is not present. */
export function mayTakePerMessage(callerId: string | undefined): callerId is string {
  if (callerId === undefined) return false;
  if (callerId === TANDEM_OWNER_ID) return isTandemPresent();
  return records.has(callerId);
}

/**
 * The record a push stream's `X-Claude-Session-Id` maps to, or undefined for
 * an unmapped stream (ownership design §9.1), in order: (1) Tandem's Claude's
 * session id — the current spawn's, while the own-spawn seam is set — maps to
 * the `tandem` record while Tandem's Claude is present (its run bound), for
 * reading only, otherwise to that spawn's `unbound-child` record; an id an
 * earlier child of Tandem's used, with no spawn current or not the current
 * one, is unmapped, and such an id never maps through rule 2; (2) a live
 * `claude:<id>` record (it exists and has not lapsed) maps to that record;
 * (3) anything else, or no header, is unmapped. **Pure**: creates nothing.
 */
export function pushStreamRecord(claudeSessionId: string | undefined): string | undefined {
  return mapSessionHeader(claudeSessionId)?.ownerId;
}

/**
 * How an `X-Claude-Session-Id` maps (ownership design §9.1's order), shared
 * by the push stream ({@link pushStreamRecord}) and `/api/channel-reply`
 * ({@link channelReplyGate}), so the two cannot drift apart. `currentChild` is
 * rule 1's arm: the header is the current spawn's session id, which a reply
 * never acts as (ownership design §9.2, R3.3). Undefined is unmapped.
 * **Pure**: creates nothing.
 */
export function mapSessionHeader(
  claudeSessionId: string | undefined,
): { readonly ownerId: string; readonly currentChild: boolean } | undefined {
  if (claudeSessionId === undefined) return undefined;
  const key = claudeIdKey(claudeSessionId);
  if (ownSpawnSource !== undefined) {
    const spawn = ownSpawnSource();
    if (spawn !== null && claudeIdKey(spawn.sessionId) === key) {
      return {
        ownerId: isTandemPresent() ? TANDEM_OWNER_ID : `spawn:${spawn.n}`,
        currentChild: true,
      };
    }
    if (ownChildCheck?.(claudeSessionId) === true) return undefined;
  }
  const ownerId = `claude:${key}`;
  const record = records.get(ownerId);
  return record !== undefined && record.lapsed !== true
    ? { ownerId, currentChild: false }
    : undefined;
}

/** The poll scope while ownership is off: read everything, claim nothing. */
export const UNSCOPED: InboxPollScope = Object.freeze({
  scoped: false,
  scopeOf: (): InboxDocumentScope => "holds",
  claim: (): InboxClaimOutcome => "refused",
  holding: () => [],
  chatScopeOf: (): InboxChatScope => "owns",
  commitChat: () => {},
  dropChatOwners: () => {},
  settleHandOut: () => {},
  settleThreadReplies: () => {},
  settledThrough: () => 0,
  changes: () => [],
  drainChanges: () => ({ notices: [] }),
  giveBack: () => {},
  takenBack: () => [],
  released: () => [],
});

/** Which record each drained batch came from, so a give-back reaches only that record. */
export const drainedFrom = new WeakMap<InboxChangeBatch, OwnerRecord>();

/**
 * The message losses a poll's take ended (#2358 PR 5a-2), by the commit's
 * `out`, so the poll's undo (`dropChatOwners`) puts them back: an undone take
 * is not a change of owner, and without this a message released from a
 * record would go back to it (by presence, or with its document) when another
 * session's poll that took it fails.
 */
export const lossesEndedByPoll = new WeakMap<
  InboxChatCommit,
  Map<string, { ownerId: string; cause: LossCause }>
>();

export const POLL_CLAIM_NOT_APPLIED =
  "[ownership] an inbox poll's claim of a document could not be applied; the document stays unowned";

export const LEGACY_REPLY: ReplyGate = Object.freeze({ kind: "legacy" });

/** The argument refusal (R5.2 step 1): no document id, no message text. */
export const REPLY_DOCUMENT_MISMATCH =
  "Nothing was sent: the documentId you passed is not the document of the chat message that replyTo names. Omit documentId when you reply to a chat message; the reply is filed with that message's own document.";

/** A caller with a record-less identity (R5.4): a wiring fault, or a record deleted while the call ran. */
export const REPLY_NO_RECORD =
  "tandem_reply refused: Tandem has no record for this session, so it cannot answer a chat message now. Nothing was sent. This is a fault in Tandem, not something to retry with different arguments.";

/** The same for a post (the posts PR, R1.4): true for a post, which answers no message. */
export const POST_NO_RECORD =
  "tandem_reply refused: Tandem has no record for this session, so it cannot post to chat now. Nothing was sent. This is a fault in Tandem, not something to retry with different arguments.";

const REPLY_NO_OWNER =
  "tandem_reply refused: this request carries no owner identity. This is a Tandem wiring fault, not something to retry with different arguments.";

export function chatRefused(
  reason: ChatReplyRefusal["details"]["reason"],
  holder: HolderView | null,
  facts: ChatMessageFacts,
  why: ChatRefusalWhy,
): ReplyGate {
  const { message, details } = chatReplyRefusal({
    reason,
    holder,
    why,
    ...(facts.documentId !== undefined ? { documentId: facts.documentId } : {}),
  });
  return { kind: "refused", stage: "ownership", code: "NOT_DOC_OWNER", message, details };
}

export function postRefused(
  reason: PostRefusalReason,
  holder: HolderView | null,
  documentId: string | undefined,
  extra: Omit<PostRefusalInput, "reason" | "holder" | "documentId"> = {},
): ReplyGate {
  const { message, details } = postRefusal({
    reason,
    holder,
    ...(documentId !== undefined ? { documentId } : {}),
    ...extra,
  });
  return { kind: "refused", stage: "ownership", code: "NOT_DOC_OWNER", message, details };
}

export const noOwnerIdentity = (): ReplyGate => ({
  kind: "refused",
  stage: "ownership",
  code: "INTERNAL_ERROR",
  message: REPLY_NO_OWNER,
});

/** Make `ownerId` the message's chat answerer, if it has none (R2.1). */
export function setChatAnswerer(key: string, ownerId: string): void {
  if (!ownershipEnabled() || chatAnswerer.has(key)) return;
  chatAnswerer.set(key, ownerId);
}

/**
 * Whether `callerId` owns the message under `key` right now (the posts PR,
 * R3.4's "in the replier's scope"): its per-message owner, the holder of its
 * open document, or Tandem's Claude while present for a doc-less one. A
 * carried-over message, or one whose row is gone, is nobody's.
 */
export function ownsMessage(key: string, callerId: string): boolean {
  if (carriedOver.has(key)) return false;
  const facts = chatSide.message(key);
  if (facts === undefined) return false;
  const standing = messageStanding(key, facts);
  return standing.kind === "owned" && standing.ownerId === callerId;
}

/**
 * The `chat` refusal for the record a message loss names, replying to a
 * message that is claimable (#2358 PR 5a-2; ownership design §10.2: "its
 * reply gets the `chat` copy"). Undefined for any other caller. A message
 * with a holder to name is not claimable, and the `owned` arm refuses it
 * first, naming that holder.
 */
export function messageLossRefusal(
  key: string,
  callerId: string,
  facts: ChatMessageFacts,
): ReplyGate | undefined {
  const loss = lossByMessage.get(key);
  if (loss?.ownerId !== callerId) return undefined;
  return chatRefused("chat", null, facts, loss.cause === "released" ? "released" : "reassigned");
}

/**
 * How long a Release or Assign waits for the document's turn in its queue
 * before the route answers `409 busy` (ownership design §10.1: v4.1's
 * 10-second wait). Shorter than the tools' 20-second bound (`DOC_OP_WAIT_MS`)
 * on purpose: a person is waiting on a click, and a refused click changes
 * nothing, so trying again is cheap. A refused change is never queued. Never
 * longer than the queue's own limit either (`docOpWaitLimitMs`), so a test
 * that shortens that limit shortens this wait with it.
 */
export const OWNERSHIP_CONTROL_WAIT_MS = 10_000;

/** Thrown when a control's chat re-owe fails: nothing was changed, and the route answers 500. */
export const CONTROL_REOWE_FAILED =
  "the chat this change moves could not be marked unread again, so nothing was changed";
