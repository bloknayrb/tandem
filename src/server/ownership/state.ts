/**
 * The maps ownership keeps (records, entries, loss records, answerers, message owners), the
 * transport mode, and making a record with its label.
 *
 * One layer of `src/server/ownership/` (the list is in `types.ts`): it imports only layers
 * above it.
 */
import { randomInt } from "node:crypto";
import { CLAUDE_DESKTOP_CLIENT_NAME } from "../mcp/transport-registry.js";
import { ownershipEnabled } from "../ownership-flag.js";
import type { LossCause } from "../sessions/ownership-refusal.js";
import { tandemAgentName } from "../sessions/tandem-agent-name.js";
import type { PendingClaim } from "./decision-types.js";
import {
  chatSide,
  inboxHandover,
  logLimited,
  ownSpawnSource,
  presenceSource,
  seqSource,
  total,
  transportView,
} from "./seams.js";
import {
  CLAUDE_CODE_CLIENT_NAME,
  type DisplayKind,
  LOCAL_OWNER_ID,
  type MessageOwner,
  type OwnerRecord,
  type OwnershipEntry,
  type OwnSpawn,
  type RecordKind,
  TANDEM_OWNER_ID,
  type ThreadReplyWrite,
} from "./types.js";

export const records = new Map<string, OwnerRecord>();
export const ownerByDoc = new Map<string, OwnershipEntry>();
/**
 * Per-document handover mark (ownership design §6.3 step 2). It outlives
 * ownership entries, an unowned spell and a close and reopen, for the server
 * run: a notice at or below it was handed to an earlier owner. Only a
 * handover writes it (`handOver`), with the delivery registry's counter at
 * that moment. Read only by the notice rule, through a poll's scope
 * (`InboxPollScope.settledThrough`). One entry per document that ever had a
 * handover, never pruned.
 */
export const handoverSeq = new Map<string, number>();
/**
 * Documents closed this server run whose reopen has not yet been seen
 * (#2358 PR 3b-2b5, the reopen round): its delivery round was dropped at the
 * close, and the close's handover re-owed what its holder was handed, so its
 * reopen opens the round of the items still owed ({@link noteReopened}).
 * Added by a flag-on {@link onDocumentClosed}; taken by the first of a user
 * open's default rule ({@link applyUserOpenDefault}) or the first entry
 * written for it (a `tandem_open` take, a claim). Bounded by the documents
 * closed and not reopened this run.
 */
export const reopenRoundOwed = new Set<string>();
/**
 * Claims by writes whose outcome is not known yet (PR 2a). **Nothing reads
 * this to decide who holds or may claim a document**: no reader, no check, no
 * take, `recordHoldsState` and no scope predicate. Only the settle of the
 * same write looks its own token up. It exists so the tab-close point can
 * cancel a claim
 * (a document closed during the write gets no entry, even if it is reopened
 * before the write returns), and so tests can count it.
 */
export const pendingClaims = new Set<PendingClaim>();
/**
 * The document's loss record (ownership design §5.3): which record lost it
 * and why. **At most one per document**, because a loss stands only until the
 * document changes owner again. Kept per document rather than on the record,
 * so it is bounded by open documents and survives the loser's record being
 * deleted and re-created for the same identity (stricter than the design's
 * "a record keeps", and the only difference).
 */
export const lossByDoc = new Map<string, { ownerId: string; cause: LossCause }>();
/**
 * Who answered a thread's latest user entry (ownership design §5.5), keyed
 * `documentId \n annotationId \n item`. Written only if unset. One entry per
 * item answered this server run; forgotten when the annotation is removed
 * through MCP and on restart, and kept across a close and reopen.
 */
export const answererByItem = new Map<string, string>();

/**
 * Per-message owners of user chat messages, keyed by the row's key in
 * CTRL_ROOM's chat map (a message's identity, R3.1's terms). **Server memory
 * only**: never on a row, never in the session file, lost at restart like
 * every map here (R3.2). At most one per chat row: an owner whose row is
 * deleted goes (`forgetChatMessageOwners`, R3.6), and an owner goes with its
 * record (`deleteRecord`, R3.5a). Written by {@link setMessageOwner}, which
 * is a check-and-set: an existing owner and its origin are never overwritten
 * (R3.3); and by the user's Assign of the message
 * ({@link applyMessageControl}, #2358 PR 5a-2), **the one writer that
 * overwrites**, the narrow exception ADR-054's 5a-2 amendment states. The
 * user's controls also drop owners: a message Release, and a document's
 * Release or Assign moving the messages its close gave an owner
 * ({@link moveCloseDerivedChat}). Empty while ownership is off (every writer
 * returns at the flag first).
 */
export const ownerByMessage = new Map<string, MessageOwner>();

/**
 * A message's loss record (#2358 PR 5a-2; ownership design §10.2, "A
 * message's loss record"): the record the user's Release or Assign of the
 * message moved it away from, and why. **At most one per message**, keyed by
 * its chat key like {@link ownerByMessage}. While it stands, §7.1's table
 * skips that record ({@link messageStanding}): where the table would give the
 * message back to it (Tandem's Claude by presence, or the holder of its open
 * document), the message is claimable by anyone else instead, and that
 * record cannot take it by a poll or a reply ({@link setMessageOwner} refuses
 * it too, as a backstop that also covers a tab close). It stands until the
 * message's per-message owner changes again: a new owner is set (a take, a
 * reply, an acknowledgement, a close, an Assign), an owner is dropped by a
 * lapse, a deleted record or the end of presence ({@link releaseMessageOwners}),
 * or the user's control writes a new one. A change that only follows a
 * document or presence leaves it (decided in 5a-2, stated in ADR-054).
 * Dropped with the row ({@link forgetChatMessageOwners}) and at restart; kept
 * when the loser's record is deleted, as a document's loss is. Not counted by
 * `recordHoldsState`. Empty while ownership is off.
 */
export const lossByMessage = new Map<string, { ownerId: string; cause: LossCause }>();

/**
 * Which chat messages each record was handed, by a poll of that record that
 * committed and returned (the chat owners PR, R5.2's Ruling 4 arm: "handed"
 * means returned by a poll). Read only by the reply gate's arm for an open,
 * unowned document the caller may not claim now. It survives a re-owe of the
 * message and goes with the record (`deleteRecord`, R3.5a) or with the row
 * (`forgetChatMessageOwners`), so it is bounded by records times chat rows.
 * Empty while ownership is off.
 */
export const handedByRecord = new Map<string, Set<string>>();

/**
 * The boot's carried-over messages (the posts PR, R0.1): the user rows the
 * CTRL session's restore brought back that were `read` and not handled at
 * that moment. Taken once, by `captureCarriedOverChat` (flag on only), and
 * fixed for the run: nothing joins it later. A carried-over message is never
 * re-owed, never handed again and never given a per-message owner; a reply
 * naming one is accepted and sets no owner. Leaves when its row is deleted
 * (`forgetChatMessageOwners`: Clear chat), or when the user Assigns it
 * (#2358 PR 5a-2, Bryan's pick "Let Assign own them": `applyMessageControl`
 * takes it out of this set in the same write that gives it its owner, so a
 * message in this set never has an owner). Bounded by the restored
 * rows (at most the 200 the prune keeps). Empty while ownership is off.
 */
export const carriedOver = new Set<string>();

/**
 * Who answered each user chat message (the posts PR, R2; ownership design
 * §5.5), keyed by the message's chat key. Kept apart from the thread
 * answerers (`answererByItem`), so `forgetThreadAnswerers` never reaches it.
 * Written only if unset: by an accepted final reply (its target) and by
 * `settles` (each message it adds). **Server memory only**: dropped with the
 * row (`forgetChatMessageOwners`) and at restart; kept when the answerer's
 * record is deleted (a refusal then names no holder), as thread answerers
 * are. At most one per chat row. Empty while ownership is off.
 */
export const chatAnswerer = new Map<string, string>();

/**
 * Who wrote each accepted final reply row (the posts PR, R3.4): step 2 of
 * `settles` adds a confirmed hand-out's batch only to the confirming record's
 * own rows. Written for a final reply from a caller with a record, through
 * `tandem_reply` or, since the shim's permit (#2358 PR 4b), an accepted
 * `/api/channel-reply` from a mapped shim (never a post, an acknowledgement,
 * a channel row written while ownership was off or a local-model row, which
 * so settle only their target). Dropped with the row
 * (`forgetChatMessageOwners`) and with the record (`deleteRecord`), so a
 * record created again under the same owner id inherits none. Bounded by
 * chat rows. Empty while ownership is off.
 */
export const replierByRow = new Map<string, string>();

/** How many accepted final thread replies one record remembers (the oldest go first). */
export const MAX_THREAD_REPLY_WRITES = 256;

/**
 * Each record's accepted final thread replies (#2360), oldest first, at most
 * {@link MAX_THREAD_REPLY_WRITES}. **Server memory only**: lost at restart,
 * which fails safe (the second step does not run and the entry is owed
 * again). Dropped with the record (`deleteRecord`), so a record created again
 * under the same owner id inherits none. Empty while ownership is off.
 */
export const threadRepliesByRecord = new Map<string, ThreadReplyWrite[]>();

/**
 * Each unanswered user chat message's pickup and stall clock (#2358 PR 5d;
 * ownership design §6.5: "counts from the message's last change of owner
 * (its arrival, if it never had one)"), keyed by chat key. `since` is the
 * clock's start; `holder` the last holder the clock saw since it started
 * (ownership design §7.1's table, as {@link messageControl} reads it: an
 * owner id), or null when it has seen nobody hold the message since then.
 *
 * **Observed, not stamped at each writer.** A message's holder is derived
 * (its per-message owner, its document's holder, Tandem's Claude by
 * presence), and every change of any of those asks a republish (step 4, the
 * presence and grace hooks, {@link requestChatPublish}). The republish reads
 * the holder ({@link chatPublishState}) and restarts the clock where a
 * holder is there and differs from the last one the clock saw (a first
 * claim, or a move from one holder to another), so one definition covers
 * every path that changes a holder. A change to nobody restarts nothing on
 * its own and keeps the last holder, so holder, nobody, the same holder
 * restarts nothing: a user's reopen of a closed document reads its message
 * with nobody holding the document before the open's default rule gives it
 * back to the same holder, and two restarts there would show a stalled
 * message as fresh. A real handover to nobody (a Release, an Assign, a
 * lapse) restarts through {@link reOweChat}. A message first seen starts at
 * its own timestamp. A
 * chat handover ({@link reOweChat}: ownership design §6.5 steps 1 and 2)
 * restarts the clock at once whatever the holder becomes, and leaves
 * `holder` undefined so the next look adopts the new holder without a second
 * restart: a handover to the same holder (the self re-owe at a run start,
 * 3b-2b4b) is a new hand-out too, and §6.5 asks that a handover never show an
 * old message as instantly stalled.
 *
 * Server memory only, lost at restart (every message then starts at its own
 * timestamp). Pruned at each look to the unanswered messages, so bounded by
 * chat rows. Empty while ownership is off: every writer is reached only flag
 * on.
 */
export const messageClock = new Map<string, { since: number; holder: string | null | undefined }>();
/**
 * The chat waiting time each open document's published entry was last built
 * with ({@link publishedOwnerFields}), so a change of chat alone republishes
 * only the entries whose chat changed ({@link chatDocumentsToRefresh}). Only
 * documents with chat waiting have an entry. Empty while ownership is off.
 */
export const chatWaitingPublished = new Map<string, number>();

/**
 * A lapsed record whose re-owe failed (R0.7 of the posts PR): how many retries
 * it has had, and the pending retry's timer. Kept apart from the grace, so a
 * retry is never armed through `armGrace` (which runs the detached cap, which
 * lapses records, which re-owe: a failure there used to recurse) and never
 * counts against the cap. The first {@link MAX_REOWE_RETRIES} come one grace
 * apart; after that they keep coming, {@link SLOW_REOWE_RETRY_FACTOR} graces
 * apart, for as long as the re-owe fails (an unbounded residual, in ADR-054:
 * stopping would leave the messages owed to nobody). Dropped on success,
 * when the record is attached again, and with the record.
 */
export const reOweRetries = new Map<
  string,
  { count: number; timer?: ReturnType<typeof setTimeout> }
>();

/** How many quick retries (one grace apart) a lapsed record's failed re-owe gets. */
export const MAX_REOWE_RETRIES = 3;
/** After the quick retries, each further retry waits this many graces. */
export const SLOW_REOWE_RETRY_FACTOR = 4;

export let transportMode: "http" | "stdio" | undefined;

/**
 * Tell the module which transport this process serves. Called once from each
 * transport branch of `src/server/index.ts`. Unset — a unit test, or any
 * process no boot has told — means a tool call with no request context is
 * refused (ownership design §3.1 rule 4). Never throws: a second call with a
 * different value is logged and ignored, so it can neither fail `main()` nor
 * turn a fail-closed HTTP process into a stdio one.
 */
export function setOwnershipTransportMode(mode: "http" | "stdio"): void {
  if (!ownershipEnabled()) return;
  total("setOwnershipTransportMode", undefined, () => {
    if (transportMode === undefined) {
      transportMode = mode;
      if (mode === "stdio") ensureRecord(LOCAL_OWNER_ID, "local");
      // #2358 PR 3b-2b3a: an HTTP-mode boot has Tandem's Claude's record from
      // the start, as stdio has `local`. Stdio mode makes it only lazily.
      else ensureRecord(TANDEM_OWNER_ID, "tandem");
      return;
    }
    if (transportMode !== mode) {
      logLimited("mode", `[ownership] transport mode is ${transportMode}; ignoring ${mode}`);
    }
  });
}

export function resetTransportModeForTests(): void {
  transportMode = undefined;
}

export const toPrivateRecord = (mcpSessionId: string) => ({
  ownerId: `private:${mcpSessionId}`,
  recordKind: "child-private" as const,
});

/**
 * Whether a record's lapse is Tandem's own child's leftovers going, which starts nothing (Bryan,
 * 2026-11-23, picked from options: "No, its own lapse starts nothing (Recommended)"): a record its
 * teardown re-pointed, or the unbound-child record of a spawn that is no longer current. A
 * `--resume` terminal on the current spawn's record still counts and still re-asks.
 */
export function isOwnChildLeftover(record: OwnerRecord): boolean {
  if (record.fromOwnTeardown === true) return true;
  if (record.recordKind !== "unbound-child") return false;
  let current: OwnSpawn | null = null;
  try {
    current = ownSpawnSource?.() ?? null;
  } catch {
    current = null;
  }
  return current === null || record.ownerId !== `spawn:${current.n}`;
}

/** A rule-0 record of Tandem's own child that did not bind (design §3.1). */
export function isChildRecord(ownerId: string): boolean {
  const kind = records.get(ownerId)?.recordKind;
  return kind === "unbound-child" || kind === "child-private";
}

/**
 * §3.1's one rule for `unbound-child` and `child-private` records: on a
 * document Tandem's Claude holds they are refused with the `unbound-child`
 * copy, and they take nothing from it. Everywhere else they are a terminal.
 * No such record exists while the own-spawn seam is unset.
 */
export function guardsTandem(entry: OwnershipEntry | undefined, callerId: string): boolean {
  return entry?.ownerId === TANDEM_OWNER_ID && isChildRecord(callerId);
}

/** Whether rule 0 routes (flag on and the own-spawn seam set). */
export function ownSpawnRoutingActive(): boolean {
  return ownershipEnabled() && ownSpawnSource !== undefined;
}

/** The transport mode a boot set, or undefined. */
export function getOwnershipTransportMode(): "http" | "stdio" | undefined {
  return transportMode;
}

/** Whether Tandem's Claude is present. Always false while the flag is off. */
export function isTandemPresent(): boolean {
  if (!ownershipEnabled()) return false;
  return total("isTandemPresent", false, () => presenceSource() === true);
}

/**
 * Fixed text, true of every point the handover can fail at: nothing from the
 * error, no record and no document.
 */
const HANDOVER_FAILED =
  "[ownership] a document changed hands but its inbox handover did not complete: some of what its previous owner was shown may still count as seen, or the document's handover mark was not moved";

/**
 * The handover (ownership design §6.3's rule, as the handover PR narrows it):
 * `documentId`'s ownership just left a record, so the user comments and thread
 * replies seen on it are owed again to every reader, and its handover mark
 * becomes the delivery registry's counter. It hands nothing and moves
 * nothing: no Y.Doc write, no push, no wake.
 *
 * **Called from exactly two places, each after its function's first-line
 * flag return** (`setDocOwner` once the entry is written, `onDocumentClosed`
 * once it is deleted), with no `await` between the ownership change and this,
 * so no poll sees one without the other. **It never throws**: the change it
 * rides on has already happened and must stand. The mark is written last, so
 * a failure in the inbox half leaves it where it was (the notice rule, which
 * reads it, then errs toward a duplicate notice).
 */
export function handOver(documentId: string): void {
  try {
    inboxHandover(documentId);
    handoverSeq.set(documentId, seqSource());
  } catch {
    logLimited("handover-failed", HANDOVER_FAILED);
  }
}

/**
 * The chat side's handled keys, or none when the read throws: a failed read
 * counts every owned message as unhandled, so a record is kept rather than
 * deleted with an unanswered message. Fixed log text.
 */
export function handledKeysOrNone(): ReadonlySet<string> {
  try {
    return chatSide.handledKeys();
  } catch {
    logLimited("chat-handled-failed", CHAT_READ_FAILED);
    return new Set();
  }
}

/** Fixed texts: nothing from the error, no record, no message and no document. */
export const CHAT_READ_FAILED =
  "[ownership] reading which chat messages are answered failed; every message a session owns counts as unanswered";

/**
 * Display kind (ownership design §10.3), record kind first: only the `tandem` record is "Tandem's
 * Claude"; a `claude` record is a terminal whatever name its client sends, and so are rule 0's
 * `unbound-child` and `child-private` records (a `--resume` terminal is the expected one, #2358 PR
 * 3b-2b3a); a name decides only among the other two kinds. Nothing renders it before PR 5.
 */
export function displayKindOf(record: Pick<OwnerRecord, "recordKind" | "clientName">): DisplayKind {
  if (record.recordKind === "tandem") return tandemAgentName();
  if (record.recordKind === "bridge" || record.recordKind === "http") {
    if (record.clientName === CLAUDE_DESKTOP_CLIENT_NAME) return "Claude Desktop";
    return record.recordKind === "http" && record.clientName === CLAUDE_CODE_CLIENT_NAME
      ? "terminal"
      : "other app";
  }
  return "terminal";
}

/** The record for `ownerId`, created (with a fresh label) if it is new. */
export function ensureRecord(ownerId: string, recordKind: RecordKind): OwnerRecord {
  let record = records.get(ownerId);
  if (!record) {
    record = { ownerId, recordKind, label: mintLabel() };
    records.set(ownerId, record);
  }
  return record;
}

const LABEL_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

function randomChars(n: number): string {
  let out = "";
  for (let i = 0; i < n; i++) out += LABEL_ALPHABET[randomInt(LABEL_ALPHABET.length)];
  return out;
}

/**
 * `owner-` plus 4 random base36 characters, unique among live records. Live
 * records are bounded (the registry's 16 plus 64 detached) against 36^4
 * labels, so the retry loop ends at once in practice.
 */
function mintLabel(): string {
  const taken = new Set([...records.values()].map((r) => r.label));
  let label: string;
  do label = `owner-${randomChars(4)}`;
  while (taken.has(label));
  return label;
}

/**
 * Attached (ownership design §3.4): some registered transport carries the
 * record, and — if any of its transports ever held a `GET /mcp` stream — one
 * such stream is open. Judged from the registry's own counters, so there is
 * one count, not two. `tandem` and `local` are never judged this way.
 */
export function readAttachment(): { registered: Set<string>; attached: Set<string> } {
  const byOwner = new Map<string, { streamEver: boolean; open: boolean }>();
  for (const e of transportView()) {
    if (e.ownerId === undefined) continue;
    const seen = byOwner.get(e.ownerId) ?? { streamEver: false, open: false };
    seen.streamEver ||= e.streamEver === true;
    seen.open ||= e.openStreams > 0;
    byOwner.set(e.ownerId, seen);
  }
  const attached = new Set<string>();
  for (const [ownerId, seen] of byOwner) if (!seen.streamEver || seen.open) attached.add(ownerId);
  return { registered: new Set(byOwner.keys()), attached };
}

export function isAttached(ownerId: string): boolean {
  return readAttachment().attached.has(ownerId);
}
