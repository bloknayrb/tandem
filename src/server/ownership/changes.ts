/**
 * Changing who owns what: `setDocOwner`, a record's lapse and deletion, the user-open default,
 * presence and mode notes.
 *
 * One layer of `src/server/ownership/` (the list is in `types.ts`): it imports only layers
 * above it.
 */
import { ownershipEnabled } from "../ownership-flag.js";
import { runOutsideMcpContext } from "../sessions/context.js";
import { runWhenDocIdle } from "../sessions/doc-op-queue.js";
import {
  anotherSessionConnected,
  clearGrace,
  clearReOweRetry,
  heldDocumentIds,
  REOWE_RETRIES_SLOWED,
  recordHoldsState,
  reOweChat,
  tandemChatWaiting,
} from "./records.js";
import {
  chatSide,
  compositeObserver,
  errorText,
  graceMs,
  logLimited,
  openDocumentIds,
  requestChatPublish,
  requestPublish,
  seqSource,
  startOrWakeSink,
  total,
} from "./seams.js";
import { lossCauseOf, queueChangeNotices, readEntry } from "./standing.js";
import {
  atTurnWhileUnowned,
  defaultRuleOwner,
  FAILED_BIND_WAKE_FAILED,
  FORWARD_FAILED,
  FRAME_WAITING_FAILED,
  frameOwedForMessages,
  noteReopened,
  openOwedRounds,
  presenceOnlyChat,
  reOweDocumentChat,
  sendOwnershipFrame,
  startOrWake,
  strandedWorkWaiting,
  unansweredTandemChat,
  waitingAtDocumentChange,
  wakeTandem,
  workWaitingOnDocument,
} from "./start-or-wake.js";
import {
  carriedOver,
  ensureRecord,
  handedByRecord,
  handledKeysOrNone,
  handOver,
  isAttached,
  isOwnChildLeftover,
  isTandemPresent,
  lossByDoc,
  lossByMessage,
  MAX_REOWE_RETRIES,
  ownerByDoc,
  ownerByMessage,
  readAttachment,
  records,
  reOweRetries,
  replierByRow,
  SLOW_REOWE_RETRY_FACTOR,
  threadRepliesByRecord,
} from "./state.js";
import {
  type MessageOwner,
  type OwnerRecord,
  type OwnershipChangeCause,
  type OwnershipKind,
  TANDEM_OWNER_ID,
} from "./types.js";

/**
 * Delete a record, and what it owns per message (R3.5a): its per-message
 * owners (any still unhandled is re-owed; a lapse has already re-owed those,
 * so in practice only handled ones remain) and its "handed" memory, so no
 * owner id dangles and a record created again under the same owner id
 * inherits nothing.
 */
export function deleteRecord(record: OwnerRecord): void {
  clearGrace(record);
  clearReOweRetry(record.ownerId);
  records.delete(record.ownerId);
  handedByRecord.delete(record.ownerId);
  for (const [rowKey, ownerId] of [...replierByRow]) {
    if (ownerId === record.ownerId) replierByRow.delete(rowKey);
  }
  threadRepliesByRecord.delete(record.ownerId);
  releaseMessageOwners(record.ownerId, () => true);
  // #2358 PR 5d: chat that followed a document this record held now reads
  // unowned, so its published facts change.
  requestChatPublish();
}

/**
 * Drop `ownerId`'s per-message owners that `select` picks and re-owe them
 * (ownership design §6.5; the chat side re-owes only a message that is not
 * handled, so a handled one just loses its owner). The owner-dropping entry
 * point for a record going away: a lapse (unhandled only), a deleted record
 * (all) and the end of presence ({@link noteTandemPresence}: unhandled, and
 * origin "acknowledgement" handled or not; 3b-2b4a) call it. Each dropped
 * message's loss record ends with its owner (#2358 PR 5a-2). The user's
 * controls drop owners themselves, one message at a time and throwing on a
 * failed re-owe ({@link applyMessageControl}, {@link moveCloseDerivedChat}),
 * because a control must answer the user rather than retry. Never throws.
 */
function releaseMessageOwners(
  ownerId: string,
  select: (key: string, owner: MessageOwner) => boolean,
): void {
  const dropped: Array<[string, MessageOwner]> = [];
  for (const [key, owner] of [...ownerByMessage]) {
    if (owner.ownerId !== ownerId || !select(key, owner)) continue;
    dropped.push([key, owner]);
  }
  if (dropped.length === 0) return;
  // Re-owe first (review round 1, item 16): if the re-owe fails, the owners
  // stay, so a lapsed record keeps its unhandled messages (and so its grace,
  // which retries the lapse) instead of leaving a read message with no owner.
  // A deleted record's owners go whatever happens: nothing could arm it again.
  const reOwed = reOweChat(dropped.map(([key]) => key));
  const record = records.get(ownerId);
  if (!reOwed && record !== undefined) {
    // R0.7 (the posts PR): a lapsed record keeps its owners and gets a retry
    // of its own, never a grace. A grace would run the detached cap, which
    // can lapse another record early, or this one again, from inside a lapse
    // the cap itself caused; the retry runs neither, and is bounded.
    if (record.lapsed) scheduleReOweRetry(record);
    return;
  }
  if (record !== undefined) clearReOweRetry(ownerId);
  let forwarded = false;
  for (const [key] of dropped) {
    ownerByMessage.delete(key);
    // Its owner changed again, so a loss on the message no longer stands (#2358 PR 5a-2).
    lossByMessage.delete(key);
    if (messageOwnerChanged({ key })) forwarded = true;
  }
  const keys = dropped.map(([key]) => key);
  // The `ownership` frame (3b-2d): once for the whole release, never per key.
  const framed = frameOwedForMessages(keys);
  if (framed) sendOwnershipFrame();
  // Handover gap (d) (3b-2b5): a wake went out for what was re-owed.
  if (forwarded || framed) openOwedRounds([], keys);
}

/**
 * Retry a lapsed record's failed re-owe after the grace's length, and after
 * {@link MAX_REOWE_RETRIES} tries at a slower pace, for as long as it fails
 * (R0.7). The timer is a deferral, never a grace: it is not counted by the
 * detached cap and arming it runs nothing, so arming it from inside a lapse
 * the cap caused lapses nobody early and cannot recurse. The retry re-checks that this is
 * still the same record, still lapsed and still detached, then releases its
 * unhandled messages again; a success clears the count and lets the record
 * go once it holds nothing. Outside any MCP request context, like a grace.
 */
function scheduleReOweRetry(record: OwnerRecord): void {
  const retry = reOweRetries.get(record.ownerId) ?? { count: 0 };
  if (retry.timer !== undefined) return;
  if (retry.count >= MAX_REOWE_RETRIES) logLimited("reowe-retries", REOWE_RETRIES_SLOWED);
  const delay = retry.count >= MAX_REOWE_RETRIES ? graceMs * SLOW_REOWE_RETRY_FACTOR : graceMs;
  retry.count += 1;
  const timer: ReturnType<typeof setTimeout> = runOutsideMcpContext(() =>
    setTimeout(() => {
      total("reoweRetry", undefined, () => {
        const pending = reOweRetries.get(record.ownerId);
        if (pending?.timer !== timer) return;
        pending.timer = undefined;
        if (records.get(record.ownerId) !== record || !record.lapsed) return;
        if (isAttached(record.ownerId)) return;
        const handled = handledKeysOrNone();
        releaseMessageOwners(record.ownerId, (key) => !handled.has(key));
        deleteIfGone(record);
      });
    }, delay),
  );
  timer.unref?.();
  retry.timer = timer;
  reOweRetries.set(record.ownerId, retry);
}

/**
 * The step 5 seam for a change of a message's owner (R6.4, Ruling 13): the
 * same `startOrWake` a document's change reaches, with the message forward's
 * admit (#2358 PR 3b-2b1c-b, R5). With no `change` there is no admit: the
 * observer is told, nothing is forwarded (`setMessageOwner`, for every
 * origin, the close included: Bryan's pick 1). With a `change`, the forward is
 * admitted only when the caller is not Tandem's Claude, a departure (no
 * caller and not the user: the release loop's lapse, deleted record and
 * re-owe retry) finds no other session connected (R1.7's gate, before the
 * scan), and the changed message is waiting for Tandem's Claude, owned by it
 * and not claimable (`tandemChatWaiting` on that key alone). The user's
 * Release or Assign (`byUser`, #2358 PR 5a-2) is the user's choice, so it is
 * not gated on other sessions, as a document those controls give Tandem's
 * Claude is not. Returns whether it was forwarded.
 */
export function messageOwnerChanged(change?: {
  key: string;
  caller?: string;
  byUser?: true;
}): boolean {
  // #2358 PR 5d: the published facts and the clock read the new owner.
  requestChatPublish();
  const admit = (): boolean =>
    change !== undefined &&
    change.caller !== TANDEM_OWNER_ID &&
    (change.byUser === true || change.caller !== undefined || !anotherSessionConnected()) &&
    tandemChatWaiting((k) => k === change.key);
  return startOrWake("message-owner", change === undefined ? undefined : admit);
}

/**
 * The record's client went away (ownership design §3.4): each document it holds
 * goes to the default rule. Each message it owns per message that is not
 * handled loses that owner and is re-owed (R6.2); a handled one stays with
 * the record until the record is deleted. Its change
 * notices are not moved: each move queues a `lost` notice for it, read only
 * if its record survives (a transport still registered); a record deleted
 * once its documents move takes its notices with it. A lapse records no
 * blocking loss. A
 * record with no registered transport is then deleted; one whose transport is
 * still registered keeps its label and may claim again like anyone — a grace
 * starts again if it does while still detached (`recompute`).
 */
export function lapse(record: OwnerRecord): void {
  clearGrace(record);
  record.lapsed = true;
  requestPublish(); // `connectedClient` counted it until now (#2455).
  for (const [documentId, entry] of [...ownerByDoc]) {
    if (entry.ownerId !== record.ownerId) continue;
    // At its turn in the document's queue (ownership design §4.3): at once
    // when nothing is in flight, otherwise after the running operation, so a
    // document does not change owner in the middle of one — with one
    // exception: a lapse that has waited the queue's limit runs anyway, beside
    // whatever is still running, so a dead owner cannot keep a document
    // behind an operation that never settles. A deferred move re-checks
    // everything it was decided on: this exact entry, this exact
    // record, still lapsed and still detached.
    runWhenDocIdle(
      documentId,
      () => {
        const stillThis =
          ownerByDoc.get(documentId) === entry &&
          records.get(record.ownerId) === record &&
          record.lapsed === true &&
          !isAttached(record.ownerId);
        if (stillThis) setDocOwner(documentId, defaultRuleOwner(), "lapse");
        // On every exit: a move that was no longer needed (the tab closed,
        // another record took the document) must still let a record with
        // nothing left go.
        deleteIfGone(record);
      },
      (err) => logLimited("throw:lapse", `[ownership] lapse failed: ${errorText(err)}`),
    );
  }
  const handled = ownerByMessage.size > 0 ? handledKeysOrNone() : new Set<string>();
  // A carried-over message never has an owner; judged from the boot's set
  // all the same, never from owner state (R0.1).
  releaseMessageOwners(record.ownerId, (key) => !handled.has(key) && !carriedOver.has(key));
  deleteIfGone(record);
  // The re-ask (#2358 PR 3b-2b2; the claimable row): a session that stops
  // counting may be the last other one, which makes claimable work Tandem's
  // Claude's (Bryan's pick "Yes, unless another session is open"). Asked
  // whatever the record held, so two sessions going away together are caught
  // at the second; gated in `startOrWake` like a lapse, and the pass asks the
  // whole waiting decision. Tandem's own child's leftovers going start
  // nothing (`isOwnChildLeftover`).
  if (!isOwnChildLeftover(record)) startOrWake("departure");
}

/** Delete a lapsed record once it holds nothing and no transport carries it. */
function deleteIfGone(record: OwnerRecord): void {
  if (records.get(record.ownerId) !== record || !record.lapsed) return;
  if (recordHoldsState(record)) return;
  if (!readAttachment().registered.has(record.ownerId)) deleteRecord(record);
}

/**
 * The one composite every ownership change goes through (ownership design
 * §4.3). **No enforcement here or anywhere in 1a.** Synchronous. From PR 1c
 * a claim, a take and a lapse call it at their turn in the document's
 * operation queue, and so do the user-open default and presence's moves
 * (3b-2b4a) and the user's Release and Assign (PR 5a, `controlDocumentOwner`);
 * the stale-entry backstop and a lapse whose wait ran out call it
 * where they are. (The tab-close point does
 * not come through here at all: `onDocumentClosed` deletes the entry itself.
 * `doc-op-queue.ts`'s header lists every unqueued change.) Of the design's five
 * steps, 1a runs step 2 (the entry; `null` deletes it, so unowned is always
 * the absence of an entry) and step 5's seam; 1c adds step 1's loss record.
 * Step 1's handover (`handOver`) is decided where the design puts it and
 * runs as soon as the entry is written, in the same synchronous run, so a
 * change that fails before its entry hands nothing over. Step 3 queues change
 * notices (the change-notice PR): a `gained` for the record that holds the
 * document afterwards and a `lost` for the one that held it before, each
 * only if that record exists now, is not Tandem's Claude and the cause has a
 * word (`changeCauseOf`); nothing when the holder stays the same record. It
 * has its own catch, so a throw there loses the notice (the change stands
 * and `holding` stays right) and steps 4 and 5 still run. Step 4 (publishing
 * owner fields through `broadcastOpenDocs`) is PR 5's.
 *
 * **A write's claim reaches this only once its outcome is known** (PR 2a,
 * `settleWriteClaim`): a write that is refused on its arguments, or throws,
 * never calls it, so nothing here runs for a claim that does not stand.
 * `sinceSeq` overrides the sequence source, for a claim made by an inbox
 * poll (the scope PR: the counter before that poll's pass).
 *
 * It can run inside the registry's removal path (`closeEntry`) and inside
 * another client's request (a lapse triggered by an eviction in its
 * `initialize`), so whatever a later PR adds to it must not assume a caller's
 * request context or touch the transport registry.
 */
export function setDocOwner(
  documentId: string,
  next: { ownerId: string; kind: OwnershipKind } | null,
  cause: OwnershipChangeCause,
  caller?: string,
  sinceSeq?: number,
): readonly string[] {
  if (!ownershipEnabled()) return [];
  return total("setDocOwner", [] as readonly string[], () => {
    // Read before anything is changed, so a source that throws leaves every
    // map as it was. Only for an entry about to be written: removing one (a
    // lapse to unowned, the stale-entry backstop) must not depend on it.
    const seq = next === null ? 0 : (sinceSeq ?? seqSource());
    const previousId = ownerByDoc.get(documentId)?.ownerId;
    // Step 1, the handover (ownership design §6.3): ownership leaves a
    // record. Not a claim of an unowned document, and not a change that
    // leaves the owner the same. Decided here, run below once the entry is in.
    const leavesRecord = previousId !== undefined && previousId !== next?.ownerId;
    if (leavesRecord) compositeObserver?.("handover", documentId);
    // Step 1, the loss-record half (ownership design §5.3). A loss stands
    // until the document changes owner again, and going to unowned counts.
    if (previousId !== next?.ownerId) {
      compositeObserver?.("loss", documentId);
      lossByDoc.delete(documentId);
      const lost = lossCauseOf(cause, next?.ownerId);
      if (previousId !== undefined && lost !== undefined) {
        lossByDoc.set(documentId, { ownerId: previousId, cause: lost });
      }
    }
    // Step 2, the entry.
    compositeObserver?.("entry", documentId);
    if (next === null) {
      ownerByDoc.delete(documentId);
    } else {
      // The hold mark carries over exactly when step 1 runs no handover for
      // this change (the same owner id before and after), so it moves with the
      // registry: entries are retired only at a handover.
      const prior = ownerByDoc.get(documentId);
      const holdSinceSeq = prior?.ownerId === next.ownerId ? prior.holdSinceSeq : seq;
      if (next.ownerId === TANDEM_OWNER_ID) ensureRecord(TANDEM_OWNER_ID, "tandem");
      ownerByDoc.set(documentId, {
        ownerId: next.ownerId,
        kind: next.kind,
        since: Date.now(),
        sinceSeq: seq,
        holdSinceSeq,
      });
    }
    if (leavesRecord) handOver(documentId);
    // The chat half of the handover (ownership design §6.5, R6.1): the
    // unanswered chat that follows this document is owed again. Its own
    // catch: the change above stands and the steps below still run.
    const reOwed = leavesRecord ? reOweDocumentChat(documentId) : [];
    // Step 3, change notices. Its own catch: the change above stands.
    compositeObserver?.("notices", documentId);
    if (previousId !== next?.ownerId) {
      queueChangeNotices(documentId, previousId, next?.ownerId, cause);
    }
    // Step 4, publishing (#2358 PR 5a-3; ownership design §4.3): the owner
    // fields republished through the registry (`index.ts` wires the sink to
    // `requestOwnershipPublish`, coalesced to one republish after the
    // current synchronous run, so a change inside a registry composite never
    // publishes a half-made tab list). Its own catch: the change stands.
    compositeObserver?.("publish", documentId);
    requestPublish();
    // Step 5 (ownership design §4.4). For Tandem's Claude it asks
    // `waitingAtDocumentChange`: the waiting probe, then the chat that
    // follows this document (3b-2b1b-chat-step5). After the re-owe above, so
    // chat the handover has just owed again counts. For any other owner, or
    // none, the `ownership` frame (3b-2d, `frameOwedAtDocumentChange`).
    compositeObserver?.("wake", documentId);
    // Handover gap (d) (#2358 PR 3b-2b5): when the wake is sent for a change
    // that owed items again, their delivery rounds open, so `/health` does
    // not read idle while they wait. Not for a change that re-owed nothing.
    // A Release that leaves the holder the same record (Tandem's Claude's
    // `assigned`, `claimed` or `opened` falling back to `default` while it is
    // present) starts or wakes nothing (#2358 PR 5a; Bryan's pick "Skip the
    // wake (Recommended)", 2026-11-23): only a change of holder is the user
    // handing Tandem's Claude work. Scoped to `release`, so no other cause's
    // forward changes; the frame below already skips a same-holder change.
    if (
      next !== null &&
      next.ownerId === TANDEM_OWNER_ID &&
      caller !== TANDEM_OWNER_ID &&
      cause !== "take-back" &&
      !(cause === "release" && previousId === next.ownerId) &&
      waitingAtDocumentChange(documentId, next.ownerId)
    ) {
      if (startOrWake(cause) && leavesRecord) openOwedRounds([documentId], reOwed);
    } else if (frameOwedAtDocumentChange(documentId, previousId, next, cause, caller)) {
      sendOwnershipFrame();
      if (leavesRecord) openOwedRounds([documentId], reOwed);
    }
    // The reopen round (3b-2b5): the first entry of a document reopened by a
    // `tandem_open` take or a claim, before any user open's default rule.
    if (previousId === undefined && next !== null) noteReopened(documentId);
    return reOwed;
  });
}

/**
 * Whether step 5 of {@link setDocOwner} sends the `ownership` frame (#2358 PR
 * 3b-2d; ownership design §4.4): the change moved the document to a record
 * that is not Tandem's Claude and is not the caller (its own poll, write,
 * post, reply or take never wakes anyone), or left it unowned, and work is
 * waiting on it ({@link workWaitingOnDocument}). Never for `take-back` (its own
 * wake rule, ownership design §8.2) or `stale` (a reader's backstop, inside a
 * check whose caller goes on to claim or refuse at once), and never when the
 * holder stays the same. A change to Tandem's Claude is the forward's
 * (`startOrWake`), never a frame. No licence term: refusal is the writer's,
 * at the write.
 */
function frameOwedAtDocumentChange(
  documentId: string,
  previousId: string | undefined,
  next: { ownerId: string } | null,
  cause: OwnershipChangeCause,
  caller: string | undefined,
): boolean {
  if (cause === "take-back" || cause === "stale") return false;
  if (previousId === next?.ownerId) return false;
  if (next !== null && (next.ownerId === TANDEM_OWNER_ID || caller === next.ownerId)) return false;
  return workWaitingOnDocument(documentId, next?.ownerId);
}

/**
 * The default rule for a document the user opened (ownership design §4.2:
 * `POST /api/open`, upload, scratchpad, `/api/convert`, startup restore,
 * `welcome.md`). Applied only to a document with **no** entry: re-opening a
 * tab that is already held must not move an `opened` or `assigned` document.
 * Called from the user-side callers only, never from `documents/open.ts`,
 * which `tandem_open` also runs. At the document's turn in its queue (#2358
 * PR 3b-2b4a; ownership design §4.3): at once when nothing is in flight,
 * otherwise after the running operation, re-checking at its turn that the
 * document still has no entry and is still open.
 */
export function applyUserOpenDefault(documentId: string): void {
  if (!ownershipEnabled()) return;
  total("applyUserOpenDefault", undefined, () => {
    if (ownerByDoc.has(documentId)) return;
    atTurnWhileUnowned(documentId, "applyUserOpenDefault", () => {
      const next = defaultRuleOwner();
      if (next) setDocOwner(documentId, next, "user-open");
      // The reopen round (#2358 PR 3b-2b5), once it has its owner, or none
      // (the entry just written already took it).
      noteReopened(documentId);
    });
  });
}

/**
 * Presence's consumer (#2358 PR 3b-2b4a; ownership design §4.2, §7.2, §8.1):
 * `src/server/index.ts` subscribes it to the supervisor's announced presence.
 * Each document moves at its turn in its queue, re-checked there (a
 * `tandem_open` queued ahead wins).
 *
 * - **Present:** every open document with no entry goes to the default rule,
 *   cause `presence`, so step 5 forwards waiting work as `"document"`,
 *   ungated (Bryan, 2026-11-23: "Yes, start anyway (Recommended)"). A
 *   `claimed`, `opened` or `assigned` document is untouched: take-back at a
 *   run start (3b-2b4b) is what moves a `claimed` one.
 * - **Not present:** every document Tandem's Claude holds goes unowned,
 *   unless it is present again by its turn, and its per-message owners are
 *   dropped (the flip-blocker row this closed): a message not handled is
 *   re-owed, and an acknowledgement's owner goes even when its message is
 *   handled (the chat side re-owes only what is not handled). Its record
 *   never lapses, so nothing else would drop them. Then the doc-less and
 *   closed-document chat it held by presence alone, with no per-message
 *   owner, is re-owed too (ownership design §7.2; 3b-2b4c), never a
 *   carried-over or handled message.
 */
export function noteTandemPresence(present: boolean): void {
  if (!ownershipEnabled()) return;
  // The composer summary's `tandemPresent` (#2358 PR 5a-3) changes here, even
  // when no document moves.
  requestPublish();
  total("noteTandemPresence", undefined, () => {
    if (present) {
      for (const documentId of [...openDocumentIds()]) {
        if (ownerByDoc.has(documentId)) continue;
        atTurnWhileUnowned(documentId, "noteTandemPresence", () => {
          const next = defaultRuleOwner();
          if (next) setDocOwner(documentId, next, "presence");
        });
      }
      return;
    }
    for (const [documentId, entry] of [...ownerByDoc]) {
      if (entry.ownerId !== TANDEM_OWNER_ID) continue;
      runWhenDocIdle(
        documentId,
        () => {
          if (ownerByDoc.get(documentId) !== entry || isTandemPresent()) return;
          setDocOwner(documentId, null, "presence");
        },
        (err) =>
          logLimited("throw:noteTandemPresence", `[ownership] presence failed: ${errorText(err)}`),
      );
    }
    // Read before the per-message owners go, so a message released below is
    // not counted again here.
    const presenceOnly = presenceOnlyChat();
    const handled = ownerByMessage.size > 0 ? handledKeysOrNone() : new Set<string>();
    releaseMessageOwners(
      TANDEM_OWNER_ID,
      (key, owner) =>
        owner.origin === "acknowledgement" || (!handled.has(key) && !carriedOver.has(key)),
    );
    // The `ownership` frame (3b-2d): chat held by presence alone is claimable now.
    if (presenceOnly.length > 0 && reOweChat(presenceOnly) && frameOwedForMessages(presenceOnly)) {
      sendOwnershipFrame();
      openOwedRounds([], presenceOnly);
    }
  });
}

/** The self re-owe (step 1 above); also what a managed agent's failed turn was
 *  handed (ADR-060). Returns the chat keys re-owed. */
export function reOweTandemWork(): string[] {
  if (!ownershipEnabled()) return [];
  return total<string[]>("reOweTandemWork", [], () => {
    for (const documentId of heldDocumentIds(TANDEM_OWNER_ID)) handOver(documentId);
    const keys = unansweredTandemChat();
    return keys.length > 0 && reOweChat(keys) ? keys : [];
  });
}

/**
 * The mode-unknown observer's state (#2358, the restart question). In memory
 * only, so a server run starts with both false: `modeUnknownSeen` is set
 * while the mode last read unknown (the key absent, `readModeState()`'s
 * `"indeterminate"`), and `modeKnownAsked` latches the one forward a run makes.
 */
let modeUnknownSeen = false;
let modeKnownAsked = false;

export function resetModeObservationForTests(): void {
  modeUnknownSeen = false;
  modeKnownAsked = false;
}

/**
 * The mode-unknown observer (#2358, the restart question; Bryan, 2026-11-23:
 * "Build an observer"). `events/queue.ts` installs an observer on
 * `CTRL_ROOM`'s mode key beside the other `CTRL_ROOM` observers, so the
 * Hocuspocus document swap re-installs it, and it calls this with the mode it
 * reads at install and at every change of the key. While the mode is unknown
 * (after a restart, before a client says whether it was Solo or Tandem) the
 * waiting decision counts nothing a Solo hold could cover, so nothing starts
 * or wakes Tandem's Claude; the first time in a server run the mode then
 * reads Tandem, this asks again as the Solo release does (ownership design
 * §8.3 "Leaving Solo"): forwarded to the supervisor's start-or-wake as
 * `mode-known`, which it drops while Off or refused by the licence, and whose
 * pass asks the whole waiting decision first. A Solo reading in between
 * disarms it: Solo→Tandem is the release route's (`noteSoloReleased`), so
 * the two do not both forward a change from a Solo the room saw (a window
 * that toggled before its CTRL_ROOM sync writes only `tandem`, then posts the
 * release, so both forward; the supervisor's pass joins or repeats the ask).
 * At most once per server run. The same first Tandem reading also sends the
 * `ownership` frame when work waits for another session or for nobody
 * ({@link otherOwnersWorkWaiting}), the restart question's other-owner half.
 * Flag off: nothing, and nothing recorded. Total, since it runs inside a
 * `CTRL_ROOM` transaction's observer.
 */
export function noteModeObserved(state: "solo" | "tandem" | "indeterminate"): void {
  if (!ownershipEnabled()) return;
  // The mode feeds every document's waiting (`documentWaiting` counts
  // nothing unless it reads Tandem), so a change of it asks the full
  // republish (#2358 PR 5a-3 review): a Solo→Tandem change publishes the
  // hints the Solo hold kept back at once, and the reverse clears them,
  // without waiting for the tick. Rare, so the full cost is accepted. Before
  // the latch, which governs only the start-or-wake forward. At install
  // (boot, before the sink is wired, or a swap) it asks too; coalesced, and
  // written only where something changed.
  requestPublish();
  if (modeKnownAsked) return;
  if (state === "indeterminate") {
    modeUnknownSeen = true;
    return;
  }
  if (state === "solo") {
    modeUnknownSeen = false;
    return;
  }
  if (!modeUnknownSeen) return;
  modeKnownAsked = true;
  try {
    runOutsideMcpContext(() => startOrWakeSink("mode-known"));
  } catch {
    logLimited("forward-failed", FORWARD_FAILED);
  }
  // The other-owner half (#2358, the flip-blocker row "The restart question's
  // other-owner half"): a comment made while the mode was unknown was dropped
  // by `pushEvent`'s Solo gate for every session, so sessions other than
  // Tandem's Claude are told too, by step 5's frame and only when work waits
  // for one of them. Its own catches; `total` for anything else.
  total("modeKnownFrame", undefined, () => {
    const waiting = otherOwnersWorkWaiting();
    if (waiting === undefined) return;
    sendOwnershipFrame();
    // Rounds open wherever a wake was sent for the work (`openOwedRounds`'
    // contract), so /health and the stall banner see a session that never
    // polls after it.
    openOwedRounds(waiting.documents, waiting.keys);
  });
}

/**
 * Whether work waits for a session other than Tandem's Claude, or for nobody
 * (#2358, the restart question's other-owner half), read when the mode first
 * reads Tandem after reading unknown: an open document Tandem's Claude does not
 * hold (another record holds it, or nobody does) with work waiting on it, by
 * step 5's check ({@link workWaitingOnDocument}: the waiting probe after every
 * privacy gate, then the chat that follows it), or a user chat message a fresh
 * reader would be handed that is now another record's or claimable
 * ({@link frameOwedForMessages}, the release's check). Unscoped as the frame
 * is (ownership design §9.4): it says whether to wake, not whom. Answers the
 * documents with work waiting and, when the chat half frames, the owed chat,
 * for the delivery rounds the frame opens; undefined when nothing waits. The
 * owed chat is read once for every document. The open documents and the chat
 * side are each read in their own catch: nothing, one fixed line.
 */
function otherOwnersWorkWaiting(): { documents: string[]; keys: readonly string[] } | undefined {
  let documents: string[] = [];
  try {
    documents = [...openDocumentIds()];
  } catch {
    logLimited("frame-waiting", FRAME_WAITING_FAILED);
  }
  // Read once: each document's check walks the same owed chat.
  let owed: readonly string[] = [];
  try {
    owed = chatSide.owedToFreshReader();
  } catch {
    logLimited("frame-waiting", FRAME_WAITING_FAILED);
  }
  const waitingDocuments: string[] = [];
  for (const documentId of documents) {
    const holder = readEntry(documentId)?.ownerId;
    if (holder === TANDEM_OWNER_ID) continue;
    if (workWaitingOnDocument(documentId, holder, owed)) waitingDocuments.push(documentId);
  }
  const keys = owed.length > 0 && frameOwedForMessages(owed) ? owed : [];
  if (waitingDocuments.length === 0 && keys.length === 0) return undefined;
  return { documents: waitingDocuments, keys };
}

/**
 * The observer's ask again, replayed once the supervisor has started (#2358,
 * the restart question). A window can reconnect and write the mode before the
 * supervisor exists (the boot's config sweep runs first, and a deferred
 * autostart creates none until the window opens), or while its `start()` has
 * set no standby yet; the forward then reaches nothing, and the once-per-run
 * latch would leave the waiting work unasked. `src/server/index.ts` calls
 * this after `start()` resolves, and it forwards `mode-known` again when the
 * observer has already asked this run; a forward that did land is asked
 * twice, which the supervisor's pass joins or repeats. Flag off: nothing.
 */
export function replayModeKnownAfterSupervisorStart(): void {
  if (!ownershipEnabled()) return;
  if (!modeKnownAsked) return;
  try {
    runOutsideMcpContext(() => startOrWakeSink("mode-known"));
  } catch {
    logLimited("forward-failed", FORWARD_FAILED);
  }
}

/**
 * The failed-bind wake (#2358 PR 3b-2b5; ownership design §8.7, R2.5):
 * `src/server/index.ts` subscribes it to the supervisor's failed-bind event.
 * That event is emitted synchronously from the judging site (the child's
 * exit, a stop's release, the bind window's timer), before the presence
 * announcement it causes, so the work is deferred to a later turn of the
 * event loop (`setImmediate`): by then presence has ended (3b-2b4a), the
 * documents Tandem's Claude held went unowned at their turn (each idle
 * queue's at once; one behind a running operation later), and step 5 sent
 * the unscoped `ownership` frame (3b-2d) for each with work waiting, which
 * covers other sessions. Then, unless Tandem's Claude is present again (a
 * later spawn bound), and only if work is stranded for a session to claim
 * ({@link strandedWorkWaiting}, which holds a Solo-held item back), the
 * supervisor's `requestWake` through the sink: it wakes a live child only
 * (the window's expiry leaves the unbound spawn running; an exit leaves
 * none) and asks the licence at its writer (Critical Rule 9), so the child,
 * as its `unbound-child` record, may claim and answer the stranded item. A
 * document still held behind a running operation is not counted yet; its
 * own step 5 frame reaches attached sessions when it moves. Flag off:
 * nothing (the supervisor emits no failed-bind event flag off either).
 */
export function noteFailedBind(): void {
  if (!ownershipEnabled()) return;
  total("noteFailedBind", undefined, () => {
    runOutsideMcpContext(() =>
      setImmediate(() => {
        total("noteFailedBind", undefined, () => {
          if (isTandemPresent()) return;
          if (strandedWorkWaiting()) wakeTandem(FAILED_BIND_WAKE_FAILED);
        });
      }),
    );
  });
}

/**
 * The wake for chat a lapsed holder's close re-owed with no owner (#2358, the
 * flip-blocker row "A lapsed holder whose deferred move has not run leaves a
 * closed document's chat with no owner"). Once the document is closed such a
 * message stands as a closed document's does (ownership design §7.1): Tandem's
 * Claude's while it is present, otherwise claimable per message. That is a
 * change of owner away from a record, so it is told as the release loop tells
 * one ({@link releaseMessageOwners}): each key through the message forward as
 * a departure (`messageOwnerChanged`, whose admit asks that no other session
 * is connected and that the message waits for Tandem's Claude), the
 * `ownership` frame once when a released message is now another record's or
 * claimable ({@link frameOwedForMessages}), and the delivery rounds of what
 * either woke someone for. Deferred to a microtask: the close calls
 * {@link onDocumentClosed} immediately before the registry untracks the
 * document, with no await between, and until then the message still reads as
 * following an open document nobody holds. Outside any MCP request context, in
 * its own `total`, so the close stands whatever this does.
 */
export function forwardClosedChatAfterUntrack(keys: readonly string[]): void {
  runOutsideMcpContext(() =>
    queueMicrotask(() => {
      total("closedChatForward", undefined, () => {
        if (!ownershipEnabled()) return;
        let forwarded = false;
        for (const key of keys) if (messageOwnerChanged({ key })) forwarded = true;
        const framed = frameOwedForMessages(keys);
        if (framed) sendOwnershipFrame();
        if (forwarded || framed) openOwedRounds([], keys);
      });
    }),
  );
}
