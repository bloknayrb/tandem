/**
 * The published state (owner fields per open document, the composer summary, the chat look) and a
 * chat message's control being applied.
 *
 * Computed here; written by the registry and by `ownership-publish.ts`, which call these
 * readers (#2358 PR 5a-3, PR 5d; ownership design §6.5, §10.2, §10.3). Nothing under
 * `src/server/ownership/` imports the registry or writes a Y.Doc.
 *
 * One layer of `src/server/ownership/` (the list is in `types.ts`): it imports only layers
 * above it.
 */
import {
  type NotPresentReason,
  OWNERSHIP_STALE_AFTER_MS,
  type OwnershipSummary,
  type PublishedChatMessageOwner,
  type PublishedChatOwners,
  type PublishedOwnerFields,
} from "../../shared/ownership-published.js";
import { ownershipEnabled } from "../ownership-flag.js";
import { connectedClientOf } from "../sessions/connected-client.js";
import { runWhenDocIdle } from "../sessions/doc-op-queue.js";
import type { LossCause } from "../sessions/ownership-refusal.js";
import { messageOwnerChanged, reOweTandemWork, setDocOwner } from "./changes.js";
import type { ChatPublishState, PushEventScope } from "./decision-types.js";
import {
  anotherSessionConnected,
  CHAT_HALF_FAILED,
  canTakeNow,
  claimableChatWaiting,
  DOCUMENT_HALF_FAILED,
  heldDocumentIds,
  messageControl,
  OPEN_DOCUMENTS_FAILED,
  releaseDestination,
  reOweChat,
  tandemChatWaiting,
  tandemMayTakeMessage,
} from "./records.js";
import {
  chatSide,
  chatStateMemo,
  dropChatLookIfStill,
  errorText,
  logLimited,
  openDocumentIds,
  rememberChatLook,
  requestChatPublish,
  total,
  transportView,
  waitingProbe,
} from "./seams.js";
import {
  CONTROL_REOWE_FAILED,
  inboxScopeOf,
  lostMessage,
  messageStanding,
  pushStreamRecord,
  readEntry,
} from "./standing.js";
import {
  attachedRecordCouldClaim,
  frameOwedForMessages,
  NO_CHAT_STATE,
  oldestWaiting,
  openOwedRounds,
  readLauncherFacts,
  sendOwnershipFrame,
  takeBackApplies,
  tickMessageClock,
  waitingAtDocumentChange,
  wakeTandem,
} from "./start-or-wake.js";
import {
  carriedOver,
  chatWaitingPublished,
  displayKindOf,
  isChildRecord,
  isOwnChildLeftover,
  isTandemPresent,
  lossByMessage,
  messageClock,
  ownerByDoc,
  ownerByMessage,
  records,
  transportMode,
} from "./state.js";
import { type OwnerRecord, type OwnershipEntry, TANDEM_OWNER_ID } from "./types.js";

/**
 * Take-back, the self re-owe and their wake, at each run start of Tandem's
 * Claude (#2358 PR 3b-2b4b; ownership design §8.2 as ADR-054's 3b-1
 * amendment moves it to the bind, D-own-1). `src/server/index.ts` subscribes
 * it to the supervisor's run-start event, which follows presence's
 * announcement in the same synchronous run.
 *
 * 1. **The self re-owe.** §6.3's retire step (`handOver`) over every document
 *    Tandem's Claude already holds, and §6.5 over every unanswered user chat
 *    message it owns (per message, by following a document it holds, or
 *    doc-less or on a closed document while present), so a new run, often
 *    with a fresh cursor, is owed what the previous run was handed and did not
 *    answer. It may show again a comment answered only in chat (Bryan,
 *    2026-11-23: "Accept the duplicates (Recommended)").
 * 2. **Take-back.** Every open document that is unowned or `claimed` goes to
 *    Tandem's Claude as `default`, cause `take-back`, at its turn in its
 *    queue, re-checked there: still unowned or `claimed` by another record
 *    (an `opened` or `assigned` one, or one a `tandem_open` queued ahead now
 *    holds, is left alone), Tandem's Claude still present, and, when the
 *    turn was deferred, still open. The loser records `taken back`.
 * 3. **The wake.** After the synchronous part, if anything is waiting
 *    (`tandemWorkWaiting`, which holds a Solo-held item back), the sink's
 *    `requestWake`; a take-back that ran later, at a busy queue's turn, wakes
 *    when its document's work is waiting. Step 5 forwards nothing for
 *    `take-back` (`setDocOwner`), so this is its only wake.
 */
export function noteTandemRunStart(): void {
  if (!ownershipEnabled()) return;
  total("noteTandemRunStart", undefined, () => {
    // The chat each re-owe step owed again, for the wake's delivery rounds
    // (#2358 PR 3b-2b5; handover gap (d)).
    const reOwed = reOweTandemWork();
    for (const documentId of [...openDocumentIds()]) {
      if (!takeBackApplies(documentId)) continue;
      let deferred = false;
      runWhenDocIdle(
        documentId,
        () => {
          if (!takeBackApplies(documentId) || !isTandemPresent()) return;
          if (deferred && ![...openDocumentIds()].includes(documentId)) return;
          const keys = setDocOwner(
            documentId,
            { ownerId: TANDEM_OWNER_ID, kind: "default" },
            "take-back",
          );
          if (!deferred) {
            reOwed.push(...keys);
          } else if (waitingAtDocumentChange(documentId, TANDEM_OWNER_ID)) {
            wakeTandem();
            openOwedRounds([documentId], keys);
          }
        },
        (err) => logLimited("throw:takeBack", `[ownership] take-back failed: ${errorText(err)}`),
      );
      deferred = true;
    }
    if (tandemWorkWaiting()) {
      wakeTandem();
      openOwedRounds(heldDocumentIds(TANDEM_OWNER_ID), reOwed);
    }
  });
}

/**
 * The document's entry, after clearing one whose record no longer exists
 * (**inside the document's queue only**; a reader uses `readEntry`). An
 * entry is never written for a record that does not exist, and a lapse moves a
 * record's documents before deleting it, so this is a backstop: without it
 * such an entry would refuse every session until the tab closed.
 */
export function liveEntry(documentId: string): OwnershipEntry | undefined {
  const entry = ownerByDoc.get(documentId);
  if (entry && !records.has(entry.ownerId)) {
    setDocOwner(documentId, null, "stale");
    return undefined;
  }
  return entry;
}

/**
 * Whether an `/api/events` stream that sent `claudeSessionId` as its
 * `X-Claude-Session-Id` (undefined for none) gets `event` (#2358 PR 4a;
 * ownership design §9.1, R3.4). Asked by the SSE writer for each event at the
 * moment it writes it, live and on `Last-Event-ID` replay, wake-mode streams
 * included, after the queue's Solo filter and licence refusal, so it only ever
 * removes an event. The header is mapped afresh each time
 * ({@link pushStreamRecord}), so a shim that connected before its bridge
 * initialized is mapped once the record exists. An unmapped stream gets
 * exactly today's stream. A mapped stream gets an event whose document its
 * record holds or nobody holds (an entry whose record is gone reads as
 * unowned); a chat event whose message's owner (ownership design §7.1) is its
 * record, or which is claimable (it follows an open document nobody holds,
 * or is claimable per message); and every event with no document that is not
 * chat (the Solo release wake). A chat event whose row is gone, or local-period
 * chat (which is never pushed), names no owner and is not claimable, so a
 * mapped stream does not get it. **Pure**: it marks nothing handled or
 * delivered and creates no record. True at its first line while ownership is
 * off, and true when it throws (today's stream; D4: narrowing coordinates
 * sessions and is not a security boundary).
 */
export function pushStreamAdmits(
  claudeSessionId: string | undefined,
  event: PushEventScope,
): boolean {
  if (!ownershipEnabled()) return true;
  return total("pushStreamAdmits", true, () => {
    const ownerId = pushStreamRecord(claudeSessionId);
    if (ownerId === undefined) return true;
    if (event.chatMessageKey !== undefined) {
      const facts = chatSide.message(event.chatMessageKey);
      if (facts === undefined) return false;
      const standing = messageStanding(event.chatMessageKey, facts);
      if (standing.kind === "owned") return standing.ownerId === ownerId;
      // Claimable, but never by the record it was moved away from (#2358 PR 5a-2).
      return standing.kind !== "none" && !lostMessage(event.chatMessageKey, ownerId);
    }
    if (event.documentId === undefined) return true;
    const entry = readEntry(event.documentId);
    return entry === undefined || entry.ownerId === ownerId;
  });
}

/** The second half of the move (see {@link closeDerivedChat}). Never throws. */
export function moveCloseDerivedChat(moved: { keys: string[]; changing: string[] }): void {
  for (const key of moved.keys) {
    ownerByMessage.delete(key);
    lossByMessage.delete(key);
  }
  // #2358 PR 5d: each now follows its document (its published `heldBy`).
  if (moved.keys.length > 0) requestChatPublish();
  wakeForMovedMessages(moved.changing);
}

/**
 * Step 5 for messages the user's control moved (#2358 PR 5a-2; ownership
 * design §4.4, §6.5 step 3): for each that Tandem's Claude now owns with work
 * waiting, the message forward to the supervisor's start-or-wake (the user's
 * choice, so not gated on other sessions: `byUser`); once for all of them,
 * the `ownership` frame when any now waits for another session or for
 * nobody; and, when either went out, their delivery rounds. Bryan's "Skip the
 * wake (Recommended)" holds per item: a message whose holder did not change
 * is never passed here. Never throws: the change stands.
 */
function wakeForMovedMessages(keys: readonly string[]): void {
  if (keys.length === 0) return;
  total("wakeForMovedMessages", undefined, () => {
    let forwarded = false;
    for (const key of keys) if (messageOwnerChanged({ key, byUser: true })) forwarded = true;
    const framed = frameOwedForMessages(keys);
    if (framed) sendOwnershipFrame();
    if (forwarded || framed) openOwedRounds([], keys);
  });
}

/**
 * The write of a message control (#2358 PR 5a-2), synchronous: the chat
 * handover (throws, changing nothing, if it fails), then the owner (`next`
 * undefined drops it; otherwise **overwrites** whatever owner the message
 * had, origin `assign`: the one exception to R3.3) and the message's loss
 * (`loss` undefined clears any), then step 5. `endsCarriedOver` (an Assign
 * of a carried-over message, {@link controlCarriedOver}) takes the message
 * out of the carried-over set before it gets its owner: **the one writer
 * that ends a message's carried-over status** other than its row's deletion.
 */
export function applyMessageControl(
  key: string,
  next: string | undefined,
  loss: { ownerId: string; cause: LossCause } | undefined,
  endsCarriedOver = false,
): void {
  if (!reOweChat([key])) throw new Error(CONTROL_REOWE_FAILED);
  if (endsCarriedOver && next !== undefined) carriedOver.delete(key);
  if (next === undefined) ownerByMessage.delete(key);
  else ownerByMessage.set(key, { ownerId: next, origin: "assign" });
  if (loss === undefined) lossByMessage.delete(key);
  else lossByMessage.set(key, loss);
  // #2358 PR 5d: the published facts read the new owner (and the end of a
  // carried-over status).
  requestChatPublish();
  wakeForMovedMessages([key]);
}

/**
 * Whether Tandem's Claude could claim `documentId` now, an open document
 * (#2358 PR 3b-2b1b-claimable). Present: exactly the poll's own answer,
 * `inboxScopeOf(...) === "may-claim"` (nobody holds it, its queue is idle or
 * past the bound, no blocking loss). Not present, before its first bind
 * included (Bryan's pick "Yes, even before my first Start"): nobody holds it,
 * and nothing else (a busy queue or a loss is not read; the brief's Accepted
 * 5). Pure.
 */
function claimableByTandem(documentId: string, now: number): boolean {
  if (isTandemPresent()) return inboxScopeOf(documentId, TANDEM_OWNER_ID, now) === "may-claim";
  return readEntry(documentId) === undefined;
}

/**
 * Whether anything is waiting for Tandem's Claude (#2358 PR 3b-2b1b-chat,
 * widened by 3b-2b1b-claimable). Held work, always: on a document it holds
 * (the waiting probe, `documentWaiting`), or in chat it owns
 * ({@link tandemChatWaiting}). Claimable work, only while no other session is
 * connected ({@link anotherSessionConnected}; Bryan's pick "Yes, unless
 * another session is open (Recommended)"): an open document nobody holds that
 * Tandem's Claude could claim ({@link claimableByTandem}) with a user comment
 * or user thread reply waiting on it (the same probe), or chat that follows
 * such a document ({@link claimableChatWaiting}). False while ownership is off,
 * before anything is read. The supervisor's waiting decision (`workWaiting`,
 * wired in `src/server/index.ts` by 3b-2b1c-a): a start-or-wake pass asks it
 * before it wakes or starts anything. It claims nothing:
 * synchronous; it makes no Y.Doc, registry, read-stamp or ownership write (the
 * probe, `documentWaiting`, can log a legacy migration or a failed read and
 * add to an in-memory dedup set; the chat side resolves the control room with
 * the creating getter, which exists from boot). No licence term, on purpose:
 * refusal is the supervisor's, at the call. The open documents are read first,
 * in their own catch (unwired, or a throw: none, with one fixed line), so a
 * throw in either half cannot hide claimable chat; then both halves are always
 * asked, each in its own catch, so a throw in one cannot hide a waiting answer
 * from the other (inside the document half, a throw from the held probe also
 * hides its claimable arm, which shares the catch): a failed half reads as
 * false and logs one fixed, rate-limited line with no id and no error text.
 */
export function tandemWorkWaiting(): boolean {
  if (!ownershipEnabled()) return false;
  let open = new Set<string>();
  try {
    open = new Set(openDocumentIds());
  } catch {
    logLimited("waiting-open-documents", OPEN_DOCUMENTS_FAILED);
  }
  const now = performance.now();
  const claimable = (documentId: string) =>
    open.has(documentId) && claimableByTandem(documentId, now);
  // The held arm and the claimable document arm share this one catch: a
  // throw from the held probe also hides the claimable document arm (the
  // same probe answers both), never the chat half's.
  let documents = false;
  try {
    documents =
      heldDocumentIds(TANDEM_OWNER_ID).some((documentId) =>
        waitingProbe(documentId, TANDEM_OWNER_ID),
      ) ||
      (!anotherSessionConnected() &&
        [...open].some(
          (documentId) => claimable(documentId) && waitingProbe(documentId, TANDEM_OWNER_ID),
        ));
  } catch {
    logLimited("waiting-document-half", DOCUMENT_HALF_FAILED);
  }
  // Both halves run whatever the first answered (plan review M1), so a chat
  // half that throws is logged even beside a waiting document.
  let chat = false;
  try {
    chat =
      tandemChatWaiting(() => true) ||
      (!anotherSessionConnected() && claimableChatWaiting(claimable));
  } catch {
    logLimited("waiting-chat-half", CHAT_HALF_FAILED);
  }
  return documents || chat;
}

/**
 * The owner fields of one open document's published entry (#2358 PR 5a-3;
 * ownership design §10.2), or undefined while ownership is off, so a dark
 * entry gains no key. A reader: it makes no Y.Doc write (the waiting probe can
 * log, as `documentWaiting` can; since #2358 PR 5d it ticks the message
 * clocks through the chat look and records the chat waiting time it built
 * the entry with, both server memory). Never throws: a failure reads as
 * unowned with no flag or hint.
 *
 * - `owner`: the holder's label, display kind and kind (an entry whose record
 *   is gone reads as unowned, `readEntry`'s rule); null when unowned.
 * - `stale`: `disconnected` while the holder is in its grace (or has lapsed
 *   with the document still on it); otherwise `not-checking-in` when the
 *   oldest waiting item is more than {@link OWNERSHIP_STALE_AFTER_MS} old and
 *   the holder has not polled since it was written, except for Tandem's
 *   Claude while a start is pending (ownership design §10.2: "Suppressed
 *   while a start is pending"; a pending start of Tandem's Claude helps no
 *   other holder, so it suppresses nothing else).
 * - `hint`: `unowned-waiting` for an unowned document with an item waiting,
 *   at once when no record that can take a document could claim it, after
 *   {@link OWNERSHIP_STALE_AFTER_MS} otherwise; `start-to-answer` for a
 *   document Tandem's Claude holds with an item waiting while its process is
 *   not running and no start is pending (never without a launcher).
 * - `waitingSince`: the oldest waiting item's time, only while a hint shows.
 *
 * "Waiting" is the oldest waiting comment or thread reply (the waiting
 * rule's) or, since #2358 PR 5d, the oldest user chat message that follows
 * the document and is owed to a fresh reader (ownership design §8.5's chat
 * half), timed by its pickup and stall clock (its last change of owner), so a
 * handover does not show it as long waiting at once.
 */
export function publishedOwnerFields(
  documentId: string,
  now: number = Date.now(),
): PublishedOwnerFields | undefined {
  if (!ownershipEnabled()) return undefined;
  const none: PublishedOwnerFields = { owner: null, stale: null, hint: null, waitingSince: null };
  return total("publishedOwnerFields", none, () => {
    const entry = readEntry(documentId);
    // #2358 PR 5d: chat that follows the document and waits (ownership
    // design §8.5: owed to a fresh reader) counts from its clock.
    const chatAt = chatPublishState(now).waitingByDocument.get(documentId);
    if (chatAt === undefined) chatWaitingPublished.delete(documentId);
    else chatWaitingPublished.set(documentId, chatAt);
    const itemAt = oldestWaiting(documentId);
    const waitingAt =
      itemAt === null ? (chatAt ?? null) : chatAt === undefined ? itemAt : Math.min(itemAt, chatAt);
    const waitedLong = waitingAt !== null && now - waitingAt > OWNERSHIP_STALE_AFTER_MS;
    if (entry === undefined) {
      const hinted = waitingAt !== null && (waitedLong || !attachedRecordCouldClaim(documentId));
      return hinted ? { ...none, hint: "unowned-waiting", waitingSince: waitingAt } : none;
    }
    const record = records.get(entry.ownerId) as OwnerRecord;
    const isTandem = record.recordKind === "tandem";
    const facts = isTandem ? readLauncherFacts() : undefined;
    let stale: PublishedOwnerFields["stale"] = null;
    if (record.graceTimer !== undefined || record.lapsed === true) {
      stale = "disconnected";
    } else if (
      waitedLong &&
      (record.lastPollAt === undefined || record.lastPollAt < (waitingAt as number)) &&
      !(isTandem && facts?.startPending === true)
    ) {
      stale = "not-checking-in";
    }
    const startToAnswer =
      isTandem &&
      waitingAt !== null &&
      facts !== undefined &&
      !facts.running &&
      !facts.startPending;
    return {
      owner: { label: record.label, displayKind: displayKindOf(record), kind: entry.kind },
      stale,
      hint: startToAnswer ? "start-to-answer" : null,
      waitingSince: startToAnswer ? waitingAt : null,
    };
  });
}

/**
 * The composer summary (#2358 PR 5a-3; ownership design §10.2), or undefined when none is
 * written: ownership off, stdio mode, or no launcher. `notPresentReason` takes the first that holds
 * in the order below (Bryan's pick "Add 'not set up'", 2026-11-23). `otherAiAttached`: a record
 * other than Tandem's Claude can take a document now ({@link canTakeNow}). `connectedClient` leaves
 * out Tandem's own child while it runs: `tandemRunning` speaks for it, and one that never bound
 * answers nothing. A reader; never throws.
 */
export function ownershipSummary(): OwnershipSummary | undefined {
  if (!ownershipEnabled() || transportMode !== "http") return undefined;
  return total("ownershipSummary", undefined as OwnershipSummary | undefined, () => {
    const facts = readLauncherFacts();
    if (facts === undefined) return undefined;
    const present = isTandemPresent();
    let reason: NotPresentReason | null = null;
    if (!present) {
      if (facts.off) reason = "off";
      else if (facts.notSetUp) reason = "not-set-up";
      else if (facts.stayingDown) reason = "staying-down";
      else if (facts.bindFailed) reason = "bind-failed";
      else reason = "not-started";
    }
    const others = [...records.values()].filter((r) => r.recordKind !== "tandem");
    const own = (r: OwnerRecord) =>
      isOwnChildLeftover(r) || (facts.running && isChildRecord(r.ownerId));
    const connected = others.filter((r) => r.lapsed !== true && !own(r));
    const chat = chatPublishState(Date.now());
    return {
      tandemPresent: present,
      tandemRunning: facts.running,
      tandemStartable: facts.startable,
      notPresentReason: reason,
      otherAiAttached: others.some(canTakeNow),
      connectedClient: connectedClientOf(connected, transportView()),
      chatWaiting: chat.chatWaiting,
      chatStale: chat.chatStale,
    };
  });
}

/**
 * Look at chat for the published state (#2358 PR 5d), once per synchronous
 * run ({@link chatStateMemo}; `now` is the first caller's). Ticks each
 * message's clock ({@link messageClock}: the clock's only reader-side write,
 * server memory only) and prunes the clocks of messages no longer
 * unanswered. Never throws: a failure reads as no chat at all (`total`'s
 * one rate-limited line).
 *
 * - **Which messages:** `unhandledKeys` (unanswered by the handled rule, not
 *   local-period chat), each read through {@link messageControl}.
 * - **The clock** (`since`): restarted when the message's holder differs from
 *   the one the clock last saw; a message first seen starts at its own
 *   timestamp (or now, with none, or when the timestamp is later than now:
 *   the row's `timestamp` is a client-written field, and a clock that starts
 *   in the future would never read stale).
 * - **`stale`**: no final answer for more than {@link OWNERSHIP_STALE_AFTER_MS}
 *   since `since`, and only for a message written in this server run (the
 *   restart row, Bryan's "Same rule (Recommended)").
 * - **Chat waiting and chat stale** (the summary): over the messages with no
 *   controlling badge (`heldBy` other than `document`) written in this run.
 * - **A document's chat waiting time:** over the messages that follow it and
 *   are owed to a fresh reader (`owedToFreshReader`, which already applies the
 *   restart row), the oldest clock.
 */
function chatPublishState(now: number): ChatPublishState {
  if (!ownershipEnabled()) return NO_CHAT_STATE;
  if (chatStateMemo !== undefined) return chatStateMemo;
  const state = total("chatPublishState", undefined as ChatPublishState | undefined, () =>
    lookAtChat(now),
  );
  if (state === undefined) return NO_CHAT_STATE;
  rememberChatLook(state);
  queueMicrotask(() => dropChatLookIfStill(state));
  return state;
}

function lookAtChat(now: number): ChatPublishState {
  const keys = [...chatSide.unhandledKeys()].sort();
  const owed = new Set(chatSide.owedToFreshReader());
  const owners: Record<string, PublishedChatMessageOwner> = {};
  const waitingByDocument = new Map<string, number>();
  let chatWaiting = false;
  let chatStale = false;
  const seen = new Set<string>();
  for (const key of keys) {
    const facts = chatSide.message(key);
    if (facts === undefined || facts.localPeriod) continue;
    seen.add(key);
    const control = messageControl(key, facts);
    const arrival = Math.min(facts.timestamp ?? now, now);
    const since = tickMessageClock(key, control.holder ?? null, arrival, now);
    const thisRun = facts.writtenThisRun === true;
    const stale = thisRun && now - since > OWNERSHIP_STALE_AFTER_MS;
    const record = control.holder === undefined ? undefined : records.get(control.holder);
    const staleRelease =
      control.perMessageOwner === undefined &&
      control.heldBy !== "document" &&
      !carriedOver.has(key) &&
      ownerByMessage.has(key);
    owners[key] = {
      owner:
        record === undefined ? null : { label: record.label, displayKind: displayKindOf(record) },
      heldBy: control.heldBy,
      // Exactly what `controlMessageOwner`'s Release acts on: a per-message
      // owner, or one whose record is gone (its stale backstop drops it,
      // since it holds nothing but would block every later take). The stale
      // case records no loss, and so clears any the message had, so its
      // destination is the standing read with no loss at all.
      release: control.perMessageOwner !== undefined || staleRelease,
      releaseTo:
        control.releaseTo ??
        (staleRelease
          ? releaseDestination(messageStanding(key, facts, { lost: undefined }))
          : null),
      assign: control.heldBy !== "document",
      tandemMayTake: tandemMayTakeMessage(key, facts),
      since,
      stale,
    };
    if (control.heldBy === "document") {
      const documentId = facts.documentId as string;
      if (!owed.has(key)) continue;
      const earliest = waitingByDocument.get(documentId);
      if (earliest === undefined || since < earliest) waitingByDocument.set(documentId, since);
    } else if (thisRun) {
      chatWaiting = true;
      if (stale) chatStale = true;
    }
  }
  for (const key of [...messageClock.keys()]) if (!seen.has(key)) messageClock.delete(key);
  return { owners, waitingByDocument, chatWaiting, chatStale };
}

/**
 * Each unanswered user chat message's published ownership facts (#2358 PR
 * 5d; ownership design §10.2), keyed by chat key, or undefined while
 * ownership is off, so a dark server writes no key. Written by
 * `ownership-publish.ts` under `Y_MAP_OWNERSHIP_CHAT`, in both transports
 * (nothing in them needs the launcher). Never an owner id, an owner handle,
 * a session id or a client's self-reported name (ownership design §10.3): a
 * holder is its server-minted label and its display kind. A reader but for
 * the clock ({@link chatPublishState}); never throws.
 */
export function publishedChatOwners(now: number = Date.now()): PublishedChatOwners | undefined {
  if (!ownershipEnabled()) return undefined;
  return chatPublishState(now).owners;
}

/**
 * The open documents whose published entry was built with a chat waiting
 * time other than the one chat gives now (#2358 PR 5d), so the chat
 * republish rewrites only those entries (`writePublishedOpenDocs`' narrow
 * form). Forgets a document that is no longer open. Empty flag off.
 */
export function chatDocumentsToRefresh(): string[] {
  if (!ownershipEnabled()) return [];
  return total("chatDocumentsToRefresh", [] as string[], () => {
    const open = new Set(openDocumentIds());
    const waiting = chatPublishState(Date.now()).waitingByDocument;
    const changed: string[] = [];
    for (const documentId of new Set([...chatWaitingPublished.keys(), ...waiting.keys()])) {
      if (!open.has(documentId)) {
        chatWaitingPublished.delete(documentId);
        continue;
      }
      if (chatWaitingPublished.get(documentId) !== waiting.get(documentId)) {
        changed.push(documentId);
      }
    }
    return changed.sort();
  });
}
