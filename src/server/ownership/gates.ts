/**
 * The inbox's one door (`inboxOwnership`): a poll's scope and claims, and the reply and post
 * gates.
 *
 * Like the decisions (`decisions.ts`), these are not wrapped in `total()`, and nothing here
 * logs or throws an owner id.
 *
 * One layer of `src/server/ownership/` (the list is in `types.ts`): it imports only layers
 * above it.
 */
import { ownershipEnabled } from "../ownership-flag.js";
import { type PostRefusalReason, unlinkedReplyRefusal } from "../sessions/ownership-refusal.js";
import { messageOwnerChanged, setDocOwner } from "./changes.js";
import type {
  InboxChangeBatch,
  InboxClaimCheck,
  InboxClaimOutcome,
  InboxDocumentScope,
  InboxPollScope,
  ReplyGate,
  ReplyGateDocuments,
} from "./decision-types.js";
import { rejudge, setMessageOwner } from "./lifecycle.js";
import { heldDocumentIds, noteHanded } from "./records.js";
import { chatFaultForTests, chatSide, logLimited, total } from "./seams.js";
import {
  chatRefused,
  drainedFrom,
  greetingTransportBound,
  inboxScopeOf,
  LEGACY_REPLY,
  lossesEndedByPoll,
  lostMessage,
  mapSessionHeader,
  mayTakePerMessage,
  messageLossRefusal,
  messageStanding,
  NOTICES_FAILED,
  noOwnerIdentity,
  ownsMessage,
  POLL_CLAIM_NOT_APPLIED,
  POST_NO_RECORD,
  postRefused,
  REPLY_DOCUMENT_MISMATCH,
  REPLY_NO_RECORD,
  readEntry,
  refusalFor,
  setChatAnswerer,
  standingOf,
  UNSCOPED,
  viewOf,
} from "./standing.js";
import {
  carriedOver,
  chatAnswerer,
  ensureRecord,
  handedByRecord,
  handoverSeq,
  isChildRecord,
  isTandemPresent,
  lossByDoc,
  lossByMessage,
  ownerByDoc,
  ownerByMessage,
  records,
  replierByRow,
  threadRepliesByRecord,
} from "./state.js";
import { MAX_CHANGE_NOTICES, type MessageOwnerOrigin, TANDEM_OWNER_ID } from "./types.js";

let claimCheckForTests: ((check: InboxClaimCheck, documentId: string) => boolean) | undefined;
/** Runs right after a poll claim's `setDocOwner`, for {@link setPollClaimAppliedForTests}. */
let pollClaimAppliedForTests: ((documentId: string) => void) | undefined;

let scopeReadForTests: typeof inboxScopeOf | undefined;

export function resetPollHooksForTests(): void {
  claimCheckForTests = undefined;
  pollClaimAppliedForTests = undefined;
  scopeReadForTests = undefined;
}

function pollScope(callerId: string | undefined, openIds: Iterable<string>, now: number) {
  const snapshot = new Map<string, InboxDocumentScope>();
  for (const documentId of openIds) {
    try {
      snapshot.set(documentId, (scopeReadForTests ?? inboxScopeOf)(documentId, callerId, now));
    } catch (err) {
      // Every failure, with the document id and the error's class (never
      // its message, never an owner id): the summary tells the model the
      // error is in Tandem's log.
      console.error(
        `[ownership] an inbox scope read failed for document ${documentId} (${err instanceof Error ? err.name : typeof err}); the document was not read this poll`,
      );
      snapshot.set(documentId, "unread");
    }
  }
  const passes = (check: InboxClaimCheck, documentId: string, ok: () => boolean): boolean =>
    ok() && (claimCheckForTests?.(check, documentId) ?? true);
  const scope: InboxPollScope = {
    scoped: true,
    scopeOf: (documentId) => snapshot.get(documentId) ?? "closed",
    claim: (documentId, sinceSeq, stillOpen) => {
      let changed = false;
      const outcomeAfterChange = (): InboxClaimOutcome =>
        callerId !== undefined && readEntry(documentId)?.ownerId === callerId ? "held" : "changed";
      try {
        if (callerId === undefined) return "refused";
        const applies =
          passes("claimable", documentId, () => snapshot.get(documentId) === "may-claim") &&
          passes("open", documentId, () => stillOpen) &&
          passes("unowned", documentId, () => readEntry(documentId) === undefined) &&
          // Tandem's Claude needs no record to claim (`standingOf`; the
          // ownership change creates it), every other caller does. With
          // "unowned" this is defence in depth the brief asks for: for any
          // caller but Tandem's Claude, `standingOf` below refuses a missing
          // record and the scope re-check refuses another holder anyway, so no
          // test can tell either check from `true` (a mutation run shows it).
          passes(
            "record",
            documentId,
            () => callerId === TANDEM_OWNER_ID || records.has(callerId),
          ) &&
          passes(
            "scope",
            documentId,
            () => inboxScopeOf(documentId, callerId, now) === "may-claim",
          );
        if (!applies) return "refused";
        // The kind from the same rule a write's claim uses (`standingOf`).
        const standing = standingOf(documentId, callerId, readEntry(documentId));
        if (!standing.ok || standing.holds || standing.claim === null) return "refused";
        const kind = standing.claim;
        changed = true;
        setDocOwner(documentId, { ownerId: callerId, kind }, "poll-claim", callerId, sinceSeq);
        // Tests only: what a re-entrant lapse through the detached cap does
        // here (`rejudge` below), at the one point it can happen.
        pollClaimAppliedForTests?.(documentId);
        const entry = ownerByDoc.get(documentId);
        if (entry?.ownerId !== callerId || entry.kind !== kind) {
          logLimited("poll-claim-not-applied", POLL_CLAIM_NOT_APPLIED);
          return outcomeAfterChange();
        }
        // A holder that is detached must have a grace running, or it would
        // keep the document until its transport is reaped. This can lapse
        // other records, or this one, re-entrantly (`enforceDetachedCap`).
        const record = records.get(callerId);
        if (record) rejudge(record);
        return outcomeAfterChange();
      } catch {
        logLimited("poll-claim-not-applied", POLL_CLAIM_NOT_APPLIED);
        return changed ? outcomeAfterChange() : "refused";
      }
    },
    holding: () => (callerId === undefined ? [] : heldDocumentIds(callerId)),
    chatScopeOf: (key, documentId) => {
      if (callerId === undefined || (callerId !== TANDEM_OWNER_ID && !records.has(callerId))) {
        return "neither";
      }
      // A carried-over message is never handed again (the posts PR, R0.1).
      if (carriedOver.has(key)) return "neither";
      const open = documentId !== undefined ? snapshot.get(documentId) : undefined;
      const standing = messageStanding(key, {
        documentId,
        documentOpen: open !== undefined,
        localPeriod: false,
      });
      // R4.1: chat that follows a document whose scope read threw for this
      // poll is not handed by it (a per-message owner's message still is).
      if (open === "unread" && !(standing.kind === "owned" && standing.perMessage)) {
        return "neither";
      }
      switch (standing.kind) {
        case "none":
          return "neither";
        case "owned":
          return standing.ownerId === callerId ? "owns" : "neither";
        case "with-document":
          // The snapshot's answer (decided once, at the poll's start): an
          // unowned document the caller may not claim now (busy within the
          // bound, a blocking loss) or whose read threw hands nothing (R4.2).
          // Never to the record a message loss names (#2358 PR 5a-2).
          return open === "may-claim" && !lostMessage(key, callerId) ? "claim" : "neither";
        case "per-message":
          return mayTakePerMessage(callerId) && !lostMessage(key, callerId) ? "take" : "neither";
      }
    },
    commitChat: (taken, handed, out) => {
      if (callerId === undefined) return;
      total("commitChat", undefined, () => {
        chatFaultForTests?.("commit");
        for (const key of taken) {
          const loss = lossByMessage.get(key);
          if (!setMessageOwner(key, callerId, "poll")) continue;
          out.owners.push(key);
          if (loss === undefined) continue;
          let ended = lossesEndedByPoll.get(out);
          if (ended === undefined) {
            ended = new Map();
            lossesEndedByPoll.set(out, ended);
          }
          ended.set(key, loss);
        }
        noteHanded(callerId, handed, out.handed);
      });
    },
    dropChatOwners: (out) => {
      if (callerId === undefined) return;
      total("dropChatOwners", undefined, () => {
        const memory = handedByRecord.get(callerId);
        for (const key of out.handed) memory?.delete(key);
        for (const key of out.owners) {
          const owner = ownerByMessage.get(key);
          if (owner?.ownerId !== callerId || owner.origin !== "poll") continue;
          ownerByMessage.delete(key);
          // The take ended a message loss (#2358 PR 5a-2): the undo restores
          // it, before the admit below reads the message's standing.
          const loss = lossesEndedByPoll.get(out)?.get(key);
          if (loss !== undefined && !lossByMessage.has(key)) lossByMessage.set(key, loss);
          // Runs before the poll's chat revert (mcp/inbox-tools.ts), so the admit
          // reads the poll's stamps; inert while its caller is a terminal and
          // presence cannot flip between the take and this undo (R6).
          messageOwnerChanged({ key, caller: callerId });
        }
      });
    },
    settleHandOut: (settle) => {
      if (callerId === undefined || !records.has(callerId)) return;
      total("settleHandOut", undefined, () => {
        const rows: string[] = [];
        for (const [rowKey, ownerId] of replierByRow) if (ownerId === callerId) rows.push(rowKey);
        if (rows.length === 0) return;
        for (const key of settle(rows, (key) => ownsMessage(key, callerId))) {
          setChatAnswerer(key, callerId);
        }
      });
    },
    settleThreadReplies: (settle) => {
      if (callerId === undefined || !records.has(callerId)) return;
      const writes = threadRepliesByRecord.get(callerId);
      if (writes === undefined || writes.length === 0) return;
      total("settleThreadReplies", undefined, () => {
        const done = new Set(
          settle(
            writes.map((w) => {
              const entry = ownerByDoc.get(w.documentId);
              return {
                ...w,
                holdSinceSeq: entry?.ownerId === callerId ? entry.holdSinceSeq : undefined,
              };
            }),
          ),
        );
        if (done.size === 0) return;
        const kept = writes.filter((w) => !done.has(w.replyId));
        if (kept.length > 0) threadRepliesByRecord.set(callerId, kept);
        else threadRepliesByRecord.delete(callerId);
      });
    },
    settledThrough: (documentId) => handoverSeq.get(documentId) ?? 0,
    changes: () =>
      (callerId === undefined ? undefined : records.get(callerId))?.changeNotices?.map((n) => ({
        ...n,
      })) ?? [],
    drainChanges: () => {
      const record = callerId === undefined ? undefined : records.get(callerId);
      const batch: InboxChangeBatch = { notices: record?.changeNotices ?? [] };
      if (record) {
        record.changeNotices = undefined;
        drainedFrom.set(batch, record);
      }
      return batch;
    },
    giveBack: (batch) => {
      try {
        const record = drainedFrom.get(batch);
        if (!record || records.get(record.ownerId) !== record || batch.notices.length === 0) {
          return;
        }
        const queue = [...batch.notices, ...(record.changeNotices ?? [])];
        if (queue.length > MAX_CHANGE_NOTICES) queue.splice(0, queue.length - MAX_CHANGE_NOTICES);
        record.changeNotices = queue;
      } catch {
        logLimited("notices-failed", NOTICES_FAILED);
      }
    },
    takenBack: (documentIds) =>
      documentIds.filter((id) => {
        const loss = lossByDoc.get(id);
        return callerId !== undefined && loss?.ownerId === callerId && loss.cause === "taken back";
      }),
    released: (documentIds) =>
      documentIds.filter((id) => {
        const loss = lossByDoc.get(id);
        return callerId !== undefined && loss?.ownerId === callerId && loss.cause === "released";
      }),
  };
  return scope;
}

/**
 * The reply gate (R5.2), decided **without writing anything**. The caller
 * returns a refusal before any write, and for an acceptance appends the row
 * and then calls `apply` with no `await` between (R5.1): Bryan's decision of
 * 2026-11-11 ("Chat replies always get through"): a reply never joins the
 * document operation queue. A `tandem_reply` without `replyTo`, or whose
 * `replyTo` names no user message, is a post ({@link postGate}).
 */
function replyGate(
  callerId: string | undefined,
  request: { replyTo?: string; inProgress?: boolean; documentId?: string },
  docs: ReplyGateDocuments,
): ReplyGate {
  const key = request.replyTo;
  const facts = key === undefined ? undefined : chatSide.message(key);
  // A `replyTo` that names no user message is judged as a post (Ruling
  // (reviewing session)); the handler keeps its warning.
  if (key === undefined || facts === undefined) {
    return postGate(callerId, request.documentId || undefined, docs, key !== undefined);
  }
  // 1. The arguments: an explicit documentId that is not the message's (any
  //    one, for a doc-less message).
  const explicit = request.documentId || undefined;
  if (explicit !== undefined && explicit !== facts.documentId) {
    return {
      kind: "refused",
      stage: "arguments",
      code: "INVALID_ARGUMENT",
      message: REPLY_DOCUMENT_MISMATCH,
    };
  }
  // 2. The licence is the handler's (the append is its admission point).
  // 4. Local-period chat: nobody's, never claimable (Ruling 9).
  if (facts.localPeriod) return chatRefused("chat", null, facts, "local");
  // 5. A caller that may not reply, whatever it owns.
  if (callerId === undefined) return noOwnerIdentity();
  if (callerId === TANDEM_OWNER_ID) {
    if (!isTandemPresent()) return chatRefused("not-present", null, facts, "not-present");
  } else if (!records.has(callerId)) {
    return {
      kind: "refused",
      stage: "ownership",
      code: "INTERNAL_ERROR",
      message: REPLY_NO_RECORD,
    };
  }
  const acknowledging = request.inProgress === true;
  const origin: MessageOwnerOrigin = acknowledging ? "acknowledgement" : "reply";
  // 7. Answered once (the posts PR, R2.2, R2.3; design §5.5), checked after
  //    the owner: a final reply, or an acknowledgement, to a message another
  //    record already answered.
  const answeredBy = (): ReplyGate | undefined => {
    const answerer = chatAnswerer.get(key);
    if (answerer === undefined || answerer === callerId) return undefined;
    return chatRefused("answered", viewOf(answerer), facts, "answered");
  };
  const accept = (effect: () => void): ReplyGate =>
    answeredBy() ?? {
      kind: "accepted",
      documentId: facts.documentId,
      apply: (rowKey) =>
        total("replyApply", undefined, () => {
          chatFaultForTests?.("apply");
          // A final reply (never an acknowledgement, R2.3): step 1 of
          // `settles` takes the batch's received earlier messages the caller
          // owns at the reply's acceptance, judged BEFORE this reply's own
          // claim or owner write, so a claim never brings into scope a message
          // only another session received (R3.4). Only computed here: the
          // claim or owner, the answerer and the row's writer are recorded
          // first, and the `settles` write runs in its own guard after them,
          // so a failed write cannot skip them (review round 1, item 12).
          const batch = acknowledging
            ? []
            : chatSide.settleCandidates(rowKey).filter((k) => ownsMessage(k, callerId));
          effect();
          if (acknowledging) return;
          // The caller answers the message if nobody has, and is remembered
          // as the row's writer (step 2).
          setChatAnswerer(key, callerId);
          if (records.has(callerId)) replierByRow.set(rowKey, callerId);
          if (batch.length === 0) return;
          total("replySettles", undefined, () => {
            chatFaultForTests?.("settles");
            // Each added message takes the caller as its answerer if it has none.
            for (const k of chatSide.addSettles(rowKey, batch)) setChatAnswerer(k, callerId);
          });
        }),
    };
  // 6. The owner. A carried-over message first (R0.1): it has none and gets
  //    none; any caller that may reply may take it up, and nothing is claimed.
  if (carriedOver.has(key)) return accept(() => {});
  const standing = messageStanding(key, facts);
  switch (standing.kind) {
    case "none":
      return chatRefused("chat", null, facts, "local");
    case "owned":
      if (standing.ownerId === callerId) return accept(() => {});
      if (standing.ownerId === TANDEM_OWNER_ID) ensureRecord(TANDEM_OWNER_ID, "tandem");
      if (standing.ownerId === TANDEM_OWNER_ID && isChildRecord(callerId)) {
        return chatRefused("unbound-child", viewOf(TANDEM_OWNER_ID), facts, "unbound-child");
      }
      return chatRefused("chat", viewOf(standing.ownerId), facts, "holder");
    case "with-document": {
      const documentId = standing.documentId;
      // The record the user released or reassigned the message from (#2358
      // PR 5a-2): not by a reply either, Ruling 4's arm included.
      const moved = messageLossRefusal(key, callerId, facts);
      if (moved) return moved;
      // An acknowledgement claims the document like a final reply, and sets
      // no per-message owner: the message follows the document (the posts
      // PR, R3.3, narrowing the chat owners PR's R3.3 to design §7.1).
      if (inboxScopeOf(documentId, callerId) === "may-claim") {
        return accept(() => claimForReply(key, documentId, callerId));
      }
      // Ruling 4: the document cannot be claimed now. A caller a poll handed
      // the message may still answer it, as its per-message owner; the
      // document is not claimed.
      if (handedByRecord.get(callerId)?.has(key)) {
        return accept(() => setMessageOwner(key, callerId, origin));
      }
      // A blocking loss on an unowned document (a Release to unowned, PR 5a)
      // is not a running operation.
      const lost = lossByDoc.get(documentId)?.ownerId === callerId;
      return chatRefused("chat", null, facts, lost ? "lost" : "busy");
    }
    case "per-message":
      // A claimable message with no open document to claim (doc-less, or on
      // a closed document): a final reply or an acknowledgement makes the
      // caller its per-message owner (design §7.1). Never the record the
      // user released or reassigned it from (#2358 PR 5a-2).
      return (
        messageLossRefusal(key, callerId, facts) ??
        accept(() => setMessageOwner(key, callerId, origin))
      );
  }
}

/**
 * The gate for a chat post (the posts PR, R1; design §7.3 rule 2): a
 * `tandem_reply` that names no message. Decided without writing anything;
 * an accepted post's claim, if any, runs in `apply`, after the append. A
 * post answers nothing: it sets no answerer, no per-message owner and no
 * `settles` (R1.6).
 */
function postGate(
  callerId: string | undefined,
  explicit: string | undefined,
  docs: ReplyGateDocuments,
  unmatchedReplyTo: boolean,
): ReplyGate {
  // R1.4, before anything about documents.
  if (callerId === undefined) return noOwnerIdentity();
  const isTandem = callerId === TANDEM_OWNER_ID;
  const open = explicit !== undefined && docs.isOpen(explicit);
  // What every post refusal says about how the call was judged (plan review).
  const judged = {
    ...(unmatchedReplyTo ? { unmatchedReplyTo: true } : {}),
    ...(explicit !== undefined && !open ? { namedNotOpen: true } : {}),
  };
  if (isTandem && !isTandemPresent()) return postRefused("not-present", null, explicit, judged);
  if (!isTandem && !records.has(callerId)) {
    return { kind: "refused", stage: "ownership", code: "INTERNAL_ERROR", message: POST_NO_RECORD };
  }
  const acceptPost = (documentId: string | undefined, claim?: string): ReplyGate => ({
    kind: "accepted",
    documentId,
    apply: () => {
      if (claim !== undefined)
        total("postApply", undefined, () => claimForPost(claim, callerId, docs));
    },
  });
  // R1.2: an explicit document that is open.
  if (open && explicit !== undefined) {
    const entry = readEntry(explicit);
    // A blocking loss first (`refusalFor` checks it before the entry), so it
    // wins over a holder and over a busy queue.
    const refusal = refusalFor(explicit, callerId, entry);
    if (refusal) {
      return postRefused(refusal.reason as PostRefusalReason, refusal.holder, explicit, {
        ...judged,
        ...(refusal.cause !== undefined ? { cause: refusal.cause } : {}),
        callerIsTandem: isTandem,
      });
    }
    if (entry?.ownerId === callerId) return acceptPost(explicit);
    // Unowned: claimed when the caller may claim it now (Ruling 3);
    // otherwise (its queue busy within the bound) accepted without a claim.
    return inboxScopeOf(explicit, callerId) === "may-claim"
      ? acceptPost(explicit, explicit)
      : acceptPost(explicit);
  }
  // R1.3: no documentId — stamped with the active document only if the
  // caller holds it; it never claims the active tab.
  if (explicit === undefined) {
    const active = docs.activeDocumentId();
    if (active !== undefined && readEntry(active)?.ownerId === callerId) return acceptPost(active);
  }
  // A doc-less post (or one naming a document that is not open, stamped with
  // the id given): from the doc-less chat owner only.
  if (isTandemPresent() && !isTandem) {
    ensureRecord(TANDEM_OWNER_ID, "tandem");
    return postRefused("post", viewOf(TANDEM_OWNER_ID), explicit, {
      ...judged,
      ...(heldDocumentIds(callerId).length > 0 ? { callerHolds: true } : {}),
    });
  }
  return acceptPost(explicit);
}

/**
 * An accepted post's claim of the open, unowned document it names (the
 * posts PR, R1.2; Ruling 3): the same rule a write's claim uses
 * (`standingOf`), re-checked now, applied at once (an unqueued change, cause
 * `post-claim`). A claim no longer possible by now changes nothing: the post
 * stands.
 */
function claimForPost(documentId: string, callerId: string, docs: ReplyGateDocuments): void {
  if (!docs.isOpen(documentId)) return;
  const standing = standingOf(documentId, callerId, readEntry(documentId));
  if (!standing.ok || standing.holds || standing.claim === null) return;
  setDocOwner(documentId, { ownerId: callerId, kind: standing.claim }, "post-claim", callerId);
  const record = records.get(callerId);
  if (record && ownerByDoc.get(documentId)?.ownerId === callerId) rejudge(record);
}

/**
 * An accepted reply's claim of the unowned document its message is on
 * (Ruling 3): the same rule a write's claim uses (`standingOf`), applied at
 * once (an unqueued change, cause `reply-claim`). A claim no longer possible
 * by now changes nothing: the reply stands.
 */
function claimForReply(key: string, documentId: string, callerId: string): void {
  // Still open, as the poll's claim re-checks (`stillOpen`): an entry for a
  // closed document would have no tab and no close to remove it.
  if (chatSide.message(key)?.documentOpen !== true) return;
  const standing = standingOf(documentId, callerId, readEntry(documentId));
  if (!standing.ok || standing.holds || standing.claim === null) return;
  setDocOwner(documentId, { ownerId: callerId, kind: standing.claim }, "reply-claim", callerId);
  const record = records.get(callerId);
  if (record && ownerByDoc.get(documentId)?.ownerId === callerId) rejudge(record);
}

/**
 * The `/api/channel-reply` permit (#2358 PR 4b; ownership design §9.2, §9.3,
 * R1.3, R3.3, R4.8): the same decision as `tandem_reply`'s gate, for a caller
 * the route maps itself from the shim's `X-Claude-Session-Id`, in §9.1's
 * order ({@link mapSessionHeader}). Decided **without writing anything**
 * beyond what {@link replyGate} itself may (the `tandem` record made so a
 * refusal can name it); the route appends and then calls `apply`, with no
 * `await` between, exactly as `tandem_reply` does.
 *
 * - **Tandem's Claude's session id** (rule 1, bound or not): refused with
 *   `unlinked`. A header is never enough to act as Tandem's Claude (R3.3):
 *   the bound child answers through the `tandem` server's `tandem_reply`,
 *   where its transport's bind is what identifies it.
 * - **A live `claude:<id>` record**: judged as that record by `replyGate`,
 *   replies and posts alike (ownership design §7.3, §5.5).
 * - **Unmapped** (no header, no live record, or an id an earlier child of
 *   Tandem's used): refused, with `chat` naming Tandem's Claude when the
 *   message `replyTo` names is Tandem's Claude's (one refusal instead of
 *   two), and otherwise `unlinked` (ownership design §9.3: an unmigrated
 *   direct-HTTP terminal's shim is never linked). A post names no message,
 *   so it is `unlinked`.
 *
 * `legacy` while ownership is off, so the route runs master's path.
 */
export function channelReplyGate(
  claudeSessionId: string | undefined,
  request: { replyTo?: string; inProgress?: boolean; documentId?: string },
  docs: ReplyGateDocuments,
): ReplyGate {
  if (!ownershipEnabled()) return LEGACY_REPLY;
  const mapped = mapSessionHeader(claudeSessionId);
  if (mapped !== undefined && !mapped.currentChild) return replyGate(mapped.ownerId, request, docs);
  const key = request.replyTo;
  const facts = key === undefined ? undefined : chatSide.message(key);
  if (mapped === undefined && key !== undefined && facts !== undefined) {
    if (ownsMessage(key, TANDEM_OWNER_ID)) {
      ensureRecord(TANDEM_OWNER_ID, "tandem");
      return chatRefused("chat", viewOf(TANDEM_OWNER_ID), facts, "holder");
    }
  }
  const { message, details } = unlinkedReplyRefusal(facts?.documentId);
  return { kind: "refused", stage: "ownership", code: "NOT_DOC_OWNER", message, details };
}

/**
 * **The inbox's one door into ownership** (#2358 scope PR; design §6.2,
 * §6.6, §6.8 as amended by the scope PR's brief). The inbox (`src/server/inbox/` and
 * `mcp/inbox-tools.ts`) imports this name from this file and the rate-limited logger
 * from `seams.ts` and nothing else, passes the tool caller it was
 * given along without reading it, and never reads the ownership flag:
 * `responseField` answers that for it.
 */
export const inboxOwnership = Object.freeze({
  /**
   * {@link greetingTransportBound}, for `tandem_reply` (#2358 PR 3b-2c):
   * through this door because the inbox reaches this module through this one name. The caller is passed along unread.
   */
  greetingTransportBound(caller: { readonly ownerId?: string }): boolean | undefined {
    return greetingTransportBound(caller);
  },
  /**
   * Whether `tandem_checkInbox` carries the `ownership` field. Read once at
   * the tool's registration; the handler keeps that answer for its own
   * backstop schema and for whether it emits the field, so a server never
   * answers outside the output schema it advertised.
   */
  responseField(): boolean {
    return ownershipEnabled();
  },
  /**
   * Begin a poll: the caller's scope over `openIds`, decided once, at `now`
   * (the poll's one reading of the monotonic clock, `performance.now()`, reused for acknowledgement, the pass and
   * the commit). Flag off: the unscoped answer, whoever the caller is.
   */
  begin(
    caller: { readonly ownerId?: string },
    openIds: Iterable<string>,
    now: number,
  ): InboxPollScope {
    if (!ownershipEnabled()) return UNSCOPED;
    return pollScope(caller.ownerId, openIds, now);
  },
  /**
   * The reply gate for `tandem_reply` (the chat owners PR, R5): `legacy`
   * while ownership is off, so the tool runs master's path. The caller is
   * passed along unread, as for `begin`.
   */
  replyGate(
    caller: { readonly ownerId?: string },
    request: { replyTo?: string; inProgress?: boolean; documentId?: string },
    docs: ReplyGateDocuments,
  ): ReplyGate {
    if (!ownershipEnabled()) return LEGACY_REPLY;
    return replyGate(caller.ownerId, request, docs);
  },
  /**
   * Which handled rule chat follows (the posts PR, R3.2): `"settles"` with
   * ownership on (a final reply's `replyTo` or `settles`, no sweep),
   * `"sweep"` off (master's `answeredChatIds`). For the one inbox reader
   * with no poll scope to ask, #2419's owed-at-switch set.
   */
  chatRule(): "settles" | "sweep" {
    return ownershipEnabled() ? "settles" : "sweep";
  },
  /**
   * Whether the comment threads' handled filter applies (#2360 PR B): the
   * waiting rule's half, for the one reader with no poll scope to ask. The
   * same flag read a poll's `scoped` comes from (`begin`), so the poll and
   * the waiting rule agree in every harness, wired or not.
   */
  threadHandledFilter(): boolean {
    return ownershipEnabled();
  },
});

/**
 * Tests only (#2358 flip-blocker row, the chat claim's `"changed"` outcome):
 * run `hook` right after a poll claim's `setDocOwner`, where a re-entrant
 * lapse through the detached cap can move the document away. Reset by
 * `resetOwnershipForTests`.
 */
export function setPollClaimAppliedForTests(
  hook: ((documentId: string) => void) | undefined,
): void {
  pollClaimAppliedForTests = hook;
}

/**
 * Force one of a poll claim's commit-time checks to fail for a test (it is
 * ANDed with the real check, so it can never make a failing check pass).
 * The checks cannot fail while the commit stays synchronous except through
 * re-entrancy, which an ESM spy cannot reach. Undefined clears it.
 */
export function setInboxClaimCheckForTests(
  hook: ((check: InboxClaimCheck, documentId: string) => boolean) | undefined,
): void {
  claimCheckForTests = hook;
}

/** Replace the poll snapshot's scope read for a test (to make it throw); undefined restores it. */
export function setInboxScopeReadForTests(read: typeof inboxScopeOf | undefined): void {
  scopeReadForTests = read;
}
