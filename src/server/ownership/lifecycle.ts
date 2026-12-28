/**
 * Transports and spawns coming and going: registration, re-pointing, rejudging attachment, grace,
 * the detached cap, and a document's close.
 *
 * One layer of `src/server/ownership/` (the list is in `types.ts`): it imports only layers
 * above it.
 */
import { claudeIdKey } from "../mcp/transport-registry.js";
import { ownershipEnabled } from "../ownership-flag.js";
import { runOutsideMcpContext } from "../sessions/context.js";
import { setSpawnEndedListener } from "../sessions/owner-handle-bind.js";
import {
  applyUserOpenDefault,
  deleteRecord,
  forwardClosedChatAfterUntrack,
  lapse,
  messageOwnerChanged,
} from "./changes.js";
import {
  CHAT_CLOSE_FAILED,
  clearGrace,
  clearReOweRetry,
  isBuiltin,
  recordHoldsState,
  reOweChat,
} from "./records.js";
import {
  chatFaultForTests,
  chatSide,
  graceMs,
  logLimited,
  requestPublish,
  storeOwnSpawnSource,
  total,
  transportView,
} from "./seams.js";
import { lostMessage, queueCloseNotice } from "./standing.js";
import {
  carriedOver,
  ensureRecord,
  handOver,
  isAttached,
  isTandemPresent,
  lossByDoc,
  lossByMessage,
  ownerByDoc,
  ownerByMessage,
  ownSpawnRoutingActive,
  pendingClaims,
  readAttachment,
  records,
  reopenRoundOwed,
  toPrivateRecord,
} from "./state.js";
import {
  MAX_DETACHED_RECORDS,
  type MessageOwnerOrigin,
  type OwnerRecord,
  type OwnSpawn,
  type RecordKind,
  TANDEM_OWNER_ID,
} from "./types.js";

/**
 * The own-spawn seam (#2358 PR 3b-2b3a): the supervisor's current spawn and
 * its test for any session id one of its children ever used. While it is set
 * (and the flag is on), {@link resolveTransportRecord} applies rule 0 and the
 * MCP server chooses a transport's record after its bind is confirmed.
 * `src/server/index.ts` sets it once, inside the launcher supervisor's setup,
 * together with presence's consumer (#2358 PR 3b-2b4a; Bryan, 2026-11-23:
 * "Build dark, switch on with 3b-2b4"); a source pin holds that. Flag off it
 * routes nothing ({@link ownSpawnRoutingActive}). Undefined clears it;
 * `resetOwnershipForTests` clears it too.
 */
export function setOwnSpawnSource(
  source: (() => OwnSpawn | null) | undefined,
  isOwnChild?: (sessionId: string) => boolean,
): void {
  storeOwnSpawnSource(source, isOwnChild);
  // Teardown re-pointing (#2358 PR 3b-2b3b) listens only while the seam is
  // set, so an unset seam leaves a spawn's teardown exactly as it was.
  setSpawnEndedListener(source === undefined ? undefined : noteOwnSpawnEnded);
}

/**
 * Retirement and demotion at each spawn (ownership design §3.1; #2358 PR
 * 3b-2b3b), called at each spawn's start through the supervisor's
 * `onSpawnStarted` event, which `index.ts` subscribes beside the seam
 * (3b-2b4a); a no-op unless rule 0 routes
 * ({@link ownSpawnRoutingActive}). Every earlier spawn's `unbound-child`
 * record is retired: each of its transports (a `--resume` terminal included)
 * moves to a fresh `child-private` record of its own, then the record lapses,
 * so its documents go to the default rule and its unanswered messages lose
 * their owner, exactly as a lapse moves them. A plain `claude:` record
 * holding the new spawn's session id is demoted the same way, its transports
 * going to this spawn's `unbound-child` record. Never the `tandem` record.
 */
export function noteOwnSpawnStarted(spawn: OwnSpawn): void {
  if (!ownSpawnRoutingActive()) return;
  total("noteOwnSpawnStarted", undefined, () => {
    const current = `spawn:${spawn.n}`;
    for (const record of [...records.values()]) {
      if (record.recordKind === "unbound-child" && record.ownerId !== current) {
        repointTransports(record.ownerId, toPrivateRecord);
        lapse(record);
      }
    }
    const demoted = records.get(`claude:${claudeIdKey(spawn.sessionId)}`);
    if (demoted?.recordKind === "claude") {
      repointTransports(demoted.ownerId, () => ({ ownerId: current, recordKind: "unbound-child" }));
      lapse(demoted);
    }
  });
}

/**
 * A spawn's teardown (ownership design §3.3; #2358 PR 3b-2b3b): its bound
 * transports still registered, which rule 0 put on `tandem`, move to fresh
 * `child-private` records, one each. The `tandem` record keeps its
 * documents: presence decides what it holds, not the run. Reached from
 * `endSpawn` only while the seam is set, and a no-op unless rule 0 routes.
 */
function noteOwnSpawnEnded(boundMcpSessionIds: readonly string[]): void {
  if (!ownSpawnRoutingActive()) return;
  const bound = new Set(boundMcpSessionIds);
  total("noteOwnSpawnEnded", undefined, () => {
    for (const r of repointTransports(TANDEM_OWNER_ID, toPrivateRecord, bound))
      r.fromOwnTeardown = true;
  });
}

/**
 * Move `fromOwnerId`'s registered transports (only those in `only`, when
 * given) to the records `to` names, creating each, and re-judge them. The
 * old record is the caller's to re-judge or lapse.
 */
function repointTransports(
  fromOwnerId: string,
  to: (mcpSessionId: string) => { ownerId: string; recordKind: RecordKind },
  only?: ReadonlySet<string>,
): ReadonlySet<OwnerRecord> {
  const moved = new Set<OwnerRecord>();
  for (const entry of transportView()) {
    const sid = entry.sessionId;
    if (
      entry.ownerId !== fromOwnerId ||
      sid === undefined ||
      (only !== undefined && !only.has(sid))
    )
      continue;
    const next = to(sid);
    const record = ensureRecord(next.ownerId, next.recordKind);
    record.clientName = entry.clientName;
    entry.ownerId = next.ownerId;
    moved.add(record);
  }
  for (const record of moved) rejudge(record);
  return moved;
}

/**
 * A transport of `ownerId` is now in the registry: create the record if it is
 * new (minting its label), take the latest client name, and re-judge
 * attachment. Called right after `registry.add` resolves.
 */
export function noteTransportRegistered(
  ownerId: string | undefined,
  info: { recordKind: RecordKind; clientName?: string },
): void {
  if (!ownershipEnabled() || ownerId === undefined) return;
  const record = total("noteTransportRegistered", undefined, () =>
    ensureRecord(ownerId, info.recordKind),
  );
  if (!record) return;
  record.clientName = info.clientName;
  rejudge(record);
  // A new session can change the summary's `otherAiAttached` and who could
  // claim an unowned document (#2358 PR 5a-3). Once per `initialize`, never
  // per request.
  requestPublish();
}

/**
 * Something about one of `ownerId`'s transports changed: a request arrived, a
 * stream opened or closed, or the transport left the registry. Re-judges
 * attachment. A no-op for an id with no record; it never creates one.
 */
export function noteTransportChanged(ownerId: string | undefined): void {
  if (!ownershipEnabled() || ownerId === undefined) return;
  const record = records.get(ownerId);
  if (record) rejudge(record);
}

/**
 * `recompute`, total. If it threw, a record must not be left with no grace and
 * no deletion: fail toward a lapse by arming a grace (its expiry re-checks
 * attachment before moving anything).
 */
export function rejudge(record: OwnerRecord): void {
  const judged = total("rejudge", false, () => {
    recompute(record);
    return true;
  });
  if (judged || isBuiltin(record) || record.graceTimer !== undefined || record.lapsed) return;
  if (records.get(record.ownerId) !== record) return;
  total("failTowardLapse", undefined, () => armGrace(record));
}

/**
 * Re-judge one record after any event. Attached → clear the grace. Detached →
 * (re)start the grace from now, so a request on a record that is still
 * detached starts a fresh grace instead of cancelling it for good (a client
 * that lost its stream and made one more request would otherwise keep its
 * documents until the idle reaper, ~37 minutes). A lapsed record that is still
 * detached is not re-armed; once its last transport goes it is deleted.
 */
function recompute(record: OwnerRecord): void {
  if (isBuiltin(record)) return;
  const { registered, attached } = readAttachment();
  if (attached.has(record.ownerId)) {
    // A record leaving its grace (#2358 PR 5a-3): a holder stops reading as
    // "disconnected", and any record counts again for the summary's
    // `otherAiAttached` (Bryan, 2026-11-24: "Republish on check-in", which
    // also asked this for a record holding nothing). Only on that change,
    // never for an attached record's every request.
    const wasDetached = record.graceTimer !== undefined || record.lapsed === true;
    clearGrace(record);
    clearReOweRetry(record.ownerId);
    record.lapsed = undefined;
    if (wasDetached) requestPublish();
    return;
  }
  if (record.lapsed && !recordHoldsState(record)) {
    if (!registered.has(record.ownerId)) deleteRecord(record);
    return;
  }
  armGrace(record);
}

/**
 * Make `ownerId` the message's per-message owner, if it has none (R3.3): a
 * check-and-set with nothing between the check and the write; an existing
 * owner and its origin are never rewritten. Never for a caller with no
 * record, and never for the record a standing message loss names (#2358 PR
 * 5a-2: §7.1's table skips it; the poll's scope and the reply gate refuse it
 * first, and this also covers a tab close, which would otherwise give a
 * released message back to its document's holder). Setting one ends the
 * message's loss: its owner changed again. Returns whether it set one. A
 * lapsed record whose message is not handled has its grace armed again, as a
 * claim does.
 */
export function setMessageOwner(
  key: string,
  ownerId: string,
  origin: MessageOwnerOrigin,
  closedDocumentId?: string,
): boolean {
  // A carried-over message is never given an owner (the posts PR, R0.1).
  if (!ownershipEnabled() || ownerByMessage.has(key) || carriedOver.has(key)) return false;
  if (lostMessage(key, ownerId)) return false;
  if (ownerId === TANDEM_OWNER_ID) ensureRecord(TANDEM_OWNER_ID, "tandem");
  const record = records.get(ownerId);
  if (!record) return false;
  ownerByMessage.set(key, {
    ownerId,
    origin,
    ...(closedDocumentId !== undefined ? { closedDocumentId } : {}),
  });
  lossByMessage.delete(key);
  messageOwnerChanged();
  if (record.lapsed) rejudge(record);
  return true;
}

function armGrace(record: OwnerRecord): void {
  // Whether a grace is starting, not being re-armed by a detached record's
  // later request (`recompute` re-arms on each one).
  const starting = record.graceTimer === undefined;
  clearGrace(record);
  record.graceArmedAt = Date.now();
  // Armed outside any MCP request context: the event that detached this record
  // may be another client's request (an LRU eviction inside its initialize, a
  // DELETE), and a timer keeps the context it was created in. The lapse must
  // not run as that caller.
  const timer: ReturnType<typeof setTimeout> = runOutsideMcpContext(() =>
    setTimeout(() => onGraceExpired(record.ownerId, timer), graceMs),
  );
  timer.unref?.();
  record.graceTimer = timer;
  enforceDetachedCap();
  // A record entering its grace (#2358 PR 5a-3): a holder reads as
  // "disconnected", and any record stops counting for the summary's
  // `otherAiAttached` (Bryan, 2026-11-24: "Republish on check-in"). Once per
  // grace, not per re-arm. Asked even when the cap above lapsed and deleted
  // this record: it counted for `otherAiAttached` until now, and a record
  // holding nothing moves no document, so nothing else would ask.
  if (starting) requestPublish();
}

function onGraceExpired(ownerId: string, timer: ReturnType<typeof setTimeout>): void {
  total("grace", undefined, () => {
    const record = records.get(ownerId);
    if (!record || record.graceTimer !== timer) return;
    clearGrace(record);
    if (!isAttached(ownerId)) lapse(record);
  });
}

/**
 * Past `MAX_DETACHED_RECORDS` graces, lapse early first the records that hold
 * nothing, then the ones that would expire first (expiry order, so a record
 * that keeps making requests while detached is not the first to go). Re-arming a record already in its grace does not grow the
 * count, so it cannot trigger this. A local process can trigger it on purpose —
 * a lapse accelerator, within the design's D4 (coordination, not security) —
 * and ADR-054 says so. Run outside any request context, like the timer path.
 */
function enforceDetachedCap(): void {
  // A record attached again since its grace was armed (its new transport
  // landed in the registry before its own re-judge ran) is not detached: its
  // grace ends here instead of counting against the cap.
  const { attached } = readAttachment();
  let graceEnded = false;
  for (const r of records.values()) {
    if (r.graceTimer !== undefined && attached.has(r.ownerId)) {
      clearGrace(r);
      graceEnded = true;
    }
  }
  // A record leaving its grace here (#2358 PR 5a-3) asks the republish
  // `recompute` would have asked: its own re-judge then finds no grace and
  // asks nothing, so its "disconnected" and `otherAiAttached` would wait for
  // the tick.
  if (graceEnded) requestPublish();
  const inGrace = [...records.values()].filter((r) => r.graceTimer !== undefined);
  if (inGrace.length <= MAX_DETACHED_RECORDS) return;
  // Records that hold nothing go first: lapsing one early costs nothing, so
  // `initialize` churn cannot push out a record that holds documents while
  // empty ones remain. Within each group, expiry order.
  const holds = new Map(inGrace.map((r) => [r, recordHoldsState(r)]));
  inGrace.sort(
    (a, b) =>
      Number(holds.get(a)) - Number(holds.get(b)) || (a.graceArmedAt ?? 0) - (b.graceArmedAt ?? 0),
  );
  const excess = inGrace.slice(0, inGrace.length - MAX_DETACHED_RECORDS);
  logLimited(
    "cap",
    `[ownership] more than ${MAX_DETACHED_RECORDS} records detached; lapsing ${excess.length} early`,
  );
  runOutsideMcpContext(() => {
    for (const record of excess) lapse(record);
  });
}

/** `applyUserOpenDefault` over every document open at boot (`src/server/index.ts`). */
export function applyUserOpenDefaultToDocuments(documentIds: Iterable<string>): void {
  if (!ownershipEnabled()) return;
  for (const id of documentIds) applyUserOpenDefault(id);
}

/**
 * The tab-close point (ownership design §4.2): the entry and the loss record
 * go, and a claim still pending on a write is cancelled, so a document closed
 * during a write gets no entry even if it is reopened before the write
 * returns (reopening starts from the default rule, §6.3). **The handover mark
 * stays** (§6.3 step 2: it survives a close and reopen for the server run).
 * Synchronous, with no await between its caller's check and this write. A
 * close while a record holds the document is a handover, run here once
 * the entry is gone; the document is still registered and its annotations
 * are still readable at this point (`closeDocumentById`).
 */
export function onDocumentClosed(documentId: string, filePath?: string): void {
  if (!ownershipEnabled()) return;
  total("onDocumentClosed", undefined, () => {
    const heldBy = ownerByDoc.get(documentId)?.ownerId;
    const held = heldBy !== undefined;
    reopenRoundOwed.add(documentId);
    ownerByDoc.delete(documentId);
    lossByDoc.delete(documentId);
    for (const pending of [...pendingClaims]) {
      if (pending.documentId === documentId) pendingClaims.delete(pending);
    }
    if (held) handOver(documentId);
    // The close's change notice (the change-notice PR, Ruling 8): after the
    // handover and in its own catch, so it can never skip the handover. It
    // carries the file name the document had, for the summary; the basename
    // is computed here, flag on only.
    if (held) queueCloseNotice(documentId, heldBy, filePath);
    // The close's chat half (R6.3), after the handover and in its own catch,
    // so it can never skip the handover. It is given the holder read above,
    // before the entry was deleted.
    assignClosedDocumentChat(documentId, heldBy);
  });
}

/**
 * The tab close's chat half (R6.3, Ruling 6; design §6.3 "a tab close runs
 * steps 1 to 3", §7.2): it re-owes nothing. Each unanswered, non-local-period
 * message on the document that has **no per-message owner** gets one, origin
 * "close": the holder at the close if its record exists and has not lapsed;
 * if the document was unowned, Tandem's Claude while present; otherwise
 * nobody (a lapsed holder's messages are then owned as closed-document
 * messages are, so none is left with a record nothing will arm or delete;
 * they are re-owed, and their new standing is told once the document is
 * untracked: {@link forwardClosedChatAfterUntrack}).
 * An existing per-message owner is never overwritten. Never throws.
 */
function assignClosedDocumentChat(documentId: string, heldBy: string | undefined): void {
  try {
    chatFaultForTests?.("close");
    let to: string | undefined;
    if (heldBy !== undefined) {
      const record = records.get(heldBy);
      if (record && !record.lapsed) to = heldBy;
    } else if (isTandemPresent()) {
      to = TANDEM_OWNER_ID;
    }
    if (to === undefined) {
      // A holder that lapsed (its move deferred behind a busy queue) or whose
      // record is gone: the chat that followed the document leaves that
      // record here, and the deferred move never runs once the entry is gone,
      // so this is the message's change of owner away from a record (R6.1).
      // Re-owe it, or a message the holder had read would be owed to nobody,
      // and tell its new standing once the document is untracked.
      if (heldBy !== undefined) {
        const keys = chatSide
          .messagesOn(documentId)
          .filter((key) => !ownerByMessage.has(key) && !carriedOver.has(key));
        // Through `reOweChat`, as every other handover: it also restarts each
        // message's pickup and stall clock (ownership design §6.5) and asks
        // a chat republish. A failed re-owe tells nothing.
        if (keys.length > 0 && reOweChat(keys)) forwardClosedChatAfterUntrack(keys);
      }
      return;
    }
    // A carried-over message gets no owner (`setMessageOwner` refuses it, R0.1).
    for (const key of chatSide.messagesOn(documentId)) {
      setMessageOwner(key, to, "close", documentId);
    }
  } catch {
    logLimited("chat-close-failed", CHAT_CLOSE_FAILED);
  }
}
