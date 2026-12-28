/**
 * Tests only: the snapshot, two direct setters, and the reset of everything.
 *
 * One layer of `src/server/ownership/` (the list is in `types.ts`): it imports only layers
 * above it.
 */
import { docOpQueueSizeForTests, resetDocOpQueuesForTests } from "../sessions/doc-op-queue.js";
import { setSpawnEndedListener } from "../sessions/owner-handle-bind.js";
import type { LossCause } from "../sessions/ownership-refusal.js";
import { resetModeObservationForTests } from "./changes.js";
import { resetPollHooksForTests } from "./gates.js";
import { clearGrace, clearReOweRetry, resetRecordHoldsStateCallsForTests } from "./records.js";
import { lastLogAt, resetSeamsForTests } from "./seams.js";
import {
  answererByItem,
  carriedOver,
  chatAnswerer,
  chatWaitingPublished,
  handedByRecord,
  handoverSeq,
  lossByDoc,
  lossByMessage,
  messageClock,
  ownerByDoc,
  ownerByMessage,
  pendingClaims,
  records,
  reOweRetries,
  reopenRoundOwed,
  replierByRow,
  resetTransportModeForTests,
  threadRepliesByRecord,
  transportMode,
} from "./state.js";
import type { ChangeNotice, MessageOwner, OwnerRecord, OwnershipEntry } from "./types.js";

/** Everything this module holds, for "nothing was created" assertions. */
export function ownershipSnapshotForTests(): {
  transportMode: "http" | "stdio" | undefined;
  records: OwnerRecord[];
  ownerByDoc: Array<[string, OwnershipEntry]>;
  handoverSeq: Array<[string, number]>;
  timers: number;
  losses: Array<[string, { ownerId: string; cause: LossCause }]>;
  answerers: number;
  queuedDocuments: number;
  pendingClaims: number;
  /** Each record's queued change notices, by owner id (records with none are left out). */
  changeNotices: Array<[string, ChangeNotice[]]>;
  /** The chat owners PR: per-message owners, by chat key, each with its origin. */
  messageOwners: Array<[string, MessageOwner]>;
  /** The chat owners PR: what each record was handed by its polls, by owner id. */
  handed: Array<[string, string[]]>;
  /** The posts PR: the boot's carried-over messages, sorted. */
  carriedOver: string[];
  /** The posts PR: each chat message's answerer, by chat key. */
  chatAnswerers: Array<[string, string]>;
  /** The posts PR: who wrote each accepted final reply row, by row key. */
  repliers: Array<[string, string]>;
  /** #2358 PR 5a-2: each message's loss record, by chat key. */
  messageLosses: Array<[string, { ownerId: string; cause: LossCause }]>;
} {
  return {
    transportMode,
    records: [...records.values()].map((r) => ({ ...r })),
    ownerByDoc: [...ownerByDoc],
    handoverSeq: [...handoverSeq],
    timers:
      [...records.values()].filter((r) => r.graceTimer !== undefined).length +
      [...reOweRetries.values()].filter((r) => r.timer !== undefined).length,
    losses: [...lossByDoc],
    answerers: answererByItem.size,
    queuedDocuments: docOpQueueSizeForTests(),
    pendingClaims: pendingClaims.size,
    changeNotices: [...records.values()]
      .filter((r) => (r.changeNotices?.length ?? 0) > 0)
      .map((r) => [r.ownerId, (r.changeNotices ?? []).map((n) => ({ ...n }))]),
    messageOwners: [...ownerByMessage].map(([key, owner]) => [key, { ...owner }]),
    handed: [...handedByRecord]
      .filter(([, keys]) => keys.size > 0)
      .map(([ownerId, keys]) => [ownerId, [...keys].sort()]),
    carriedOver: [...carriedOver].sort(),
    chatAnswerers: [...chatAnswerer],
    repliers: [...replierByRow],
    messageLosses: [...lossByMessage].map(([key, loss]) => [key, { ...loss }]),
  };
}

/**
 * Put a loss record on a document whatever its entry, which no production
 * path can do for an unowned one before PR 5's `released` (see `refusalFor`).
 */
export function setLossForTests(documentId: string, ownerId: string, cause: LossCause): void {
  lossByDoc.set(documentId, { ownerId, cause });
}

/** Write a document's handover mark, which in production only a handover writes. */
export function setHandoverSeqForTests(documentId: string, seq: number): void {
  handoverSeq.set(documentId, seq);
}

/** Forget everything: records, entries, timers, seams, mode. */
export function resetOwnershipForTests(): void {
  for (const record of records.values()) clearGrace(record);
  for (const ownerId of [...reOweRetries.keys()]) clearReOweRetry(ownerId);
  for (const c of [
    records,
    carriedOver,
    chatAnswerer,
    replierByRow,
    threadRepliesByRecord,
    ownerByDoc,
    lossByDoc,
    answererByItem,
    ownerByMessage,
    lossByMessage,
    handedByRecord,
    messageClock,
    chatWaitingPublished,
    pendingClaims,
    lastLogAt,
    reopenRoundOwed,
  ])
    c.clear();
  handoverSeq.clear();
  resetRecordHoldsStateCallsForTests();
  resetPollHooksForTests();
  resetDocOpQueuesForTests();
  setSpawnEndedListener(undefined);
  resetTransportModeForTests();
  resetSeamsForTests();
  resetModeObservationForTests();
}
