/**
 * Step 5 of a change: start or wake Tandem's Claude, the ownership frame, delivery rounds owed,
 * and the waiting reads those decisions rest on.
 *
 * One layer of `src/server/ownership/` (the list is in `types.ts`): it imports only layers
 * above it.
 */
import { ownershipEnabled } from "../ownership-flag.js";
import { runOutsideMcpContext } from "../sessions/context.js";
import { runWhenDocIdle } from "../sessions/doc-op-queue.js";
import type { ChatPublishState, LauncherFacts } from "./decision-types.js";
import {
  anotherSessionConnected,
  CHAT_REOWE_FAILED,
  canTakeNow,
  reOweChat,
  tandemChatWaiting,
} from "./records.js";
import {
  chatFaultForTests,
  chatSide,
  errorText,
  launcherFactsSource,
  logLimited,
  oldestWaitingProbe,
  openDocumentIds,
  ownershipFrameSink,
  requestWakeSink,
  roundOpener,
  startOrWakeSink,
  waitingProbe,
  wakeObserverForTests,
} from "./seams.js";
import { CONTROL_REOWE_FAILED, messageStanding, readEntry, standingOf } from "./standing.js";
import {
  carriedOver,
  handledKeysOrNone,
  isTandemPresent,
  messageClock,
  ownerByDoc,
  ownerByMessage,
  records,
  reopenRoundOwed,
} from "./state.js";
import {
  type OwnershipEntry,
  type OwnershipKind,
  TANDEM_OWNER_ID,
  type WakeCause,
} from "./types.js";

/** The document's ownership entry, or undefined when it is unowned. */
export function getDocOwner(documentId: string): OwnershipEntry | undefined {
  return ownerByDoc.get(documentId);
}

/**
 * Where a document goes when nobody in particular should have it (ownership
 * design §2): Tandem's Claude as `default` while it is present, otherwise
 * unowned.
 */
export function defaultRuleOwner(): { ownerId: string; kind: OwnershipKind } | null {
  return isTandemPresent() ? { ownerId: TANDEM_OWNER_ID, kind: "default" } : null;
}

/**
 * The chat half of a handover of `documentId` (R6.1): each unanswered,
 * non-local-period message on it that has no per-message owner follows the
 * document, so it is re-owed. Never the old owner's doc-less chat, and never
 * a message with a per-message owner. Returns the keys handed to the re-owe
 * (none when it threw). Never throws.
 */
export function reOweDocumentChat(documentId: string): string[] {
  try {
    chatFaultForTests?.("re-owe");
    const keys = chatSide
      .messagesOn(documentId)
      .filter((key) => !ownerByMessage.has(key) && !carriedOver.has(key));
    if (keys.length > 0) chatSide.reOwe(keys);
    return keys;
  } catch {
    logLimited("chat-reowe-failed", CHAT_REOWE_FAILED);
    return [];
  }
}

/** Fixed text: no id, no record, nothing from the error. */
export const FORWARD_FAILED =
  "[ownership] a change of owner could not be passed on to Tandem's Claude; it may not have been started or woken.";

/**
 * Start or wake Tandem's Claude for returning work (ownership design §8.4 as
 * ADR-054's 3b-2b1c-a amendment rules it): the forward from step 5 to the
 * supervisor, through the sink `src/server/index.ts` sets
 * (`setStartOrWakeSink`, which calls the supervisor's `startOrWake`). Unset,
 * the sink does nothing. The supervisor refuses at the call (flag off,
 * shutdown, live Off, the licence) and its pass asks the whole waiting
 * decision (`tandemWorkWaiting`) before it wakes or starts anything, so the
 * licence refusal is the supervisor's (Critical Rule 9), not this function's.
 *
 * In order: nothing while ownership is off; the test observer is told every
 * cause (`setWakeObserverForTests`); `user-open` is dropped; a
 * `message-owner` reaches the sink as `"message"` only when its `admit`
 * answers true (3b-2b1c-b; `messageOwnerChanged`'s), and a document cause
 * carries none; a `lapse` or a `departure` (the lapse's re-ask, 3b-2b2) is
 * dropped while another session is connected ({@link anotherSessionConnected});
 * a `departure` reaches the sink as `"departure"`, every other cause as
 * `"document"`. A `presence` (a document Tandem's Claude gets back when it
 * becomes present, 3b-2b4a) is neither dropped nor gated: Bryan's pick "Yes,
 * start anyway (Recommended)" (2026-11-23, picked from options) starts it
 * for waiting work on those documents even with another session connected. The sink runs outside any MCP request context (a forward can
 * run inside another client's request: an eviction in its `initialize`,
 * `closeEntry`), in its own catch: a throw logs one fixed line and is never
 * rethrown, so the caller's change stands. Returns whether the sink was
 * called (#2358 PR 3b-2b5: a forward that went out opens the delivery
 * round of what it was for); the supervisor may still drop it.
 */
export function startOrWake(cause: WakeCause, admit?: () => boolean): boolean {
  if (!ownershipEnabled()) return false;
  wakeObserverForTests?.(cause);
  // An open is never a reason on its own (Bryan's pick 1, "No, never by
  // itself (Recommended)", picked from options); this also covers the boot, whose restored and startup documents
  // get the default rule with this cause. A later Off-to-On default rule
  // (3b-2b4; design flip-change 13) must not reuse "user-open", or this drop
  // loses its start. That default rule is `presence` (3b-2b4a), forwarded below.
  if (cause === "user-open") return false;
  try {
    // The message forward (3b-2b1c-b, R5): only an admitted change, and the
    // admit runs here, inside this catch (its scan may throw).
    if (cause === "message-owner") {
      if (admit?.() !== true) return false;
      runOutsideMcpContext(() => startOrWakeSink("message"));
      return true;
    }
    // One gate toward Bryan's pick 2 ("Only if no other session is open
    // (Recommended)", picked from options): a
    // holder going away forwards nothing while another session is connected.
    // The departing record never counts (`lapse` marks it lapsed before any
    // move). Only `lapse` is a holder going away: no other cause reaches here
    // with a caller that is not Tandem's Claude, so the others are forwarded
    // unchecked. A later writer that hands Tandem's Claude a document decides
    // its own rule. A `departure` (the lapse's re-ask, 3b-2b2) is gated the
    // same way and keeps its own name at the sink. `presence` is not gated
    // (Bryan, 2026-11-23: "Yes, start anyway (Recommended)").
    if ((cause === "lapse" || cause === "departure") && anotherSessionConnected()) return false;
    runOutsideMcpContext(() => startOrWakeSink(cause === "departure" ? "departure" : "document"));
    return true;
  } catch {
    logLimited("forward-failed", FORWARD_FAILED);
    return false;
  }
}

/** Fixed text: no id, no record, nothing from the error. */
const ROUNDS_FAILED =
  "[ownership] the delivery round of work owed again could not be opened; /health may read idle while it waits.";

/**
 * Open the delivery rounds of work just owed again (#2358 PR 3b-2b5): each of
 * `documentIds` whose items a fresh reader would be handed now (the waiting
 * probe, for whoever holds it, or nobody), and each of `keys` a fresh reader
 * would be handed and that was not carried over. Called only where a wake has
 * been sent for that work (step 5's forward or frame, a release's, the run
 * start's) or where a document is reopened, so no round opens for work
 * nobody is told of, a reopen aside. Outside any MCP request context and in
 * its own catch, so the change it follows stands.
 */
export function openOwedRounds(documentIds: readonly string[], keys: readonly string[]): void {
  // Unwired (a unit test that sets no opener), nothing is read: the probe and
  // the chat side are asked only for a round that can be opened.
  const open = roundOpener;
  if (open === undefined) return;
  try {
    const documents = documentIds.filter((documentId) =>
      waitingProbe(documentId, ownerByDoc.get(documentId)?.ownerId ?? ""),
    );
    const owed = keys.length > 0 ? new Set(chatSide.owedToFreshReader()) : new Set<string>();
    const messages = keys.filter((key) => owed.has(key) && !carriedOver.has(key));
    if (documents.length === 0 && messages.length === 0) return;
    runOutsideMcpContext(() => open({ documents, messages }));
  } catch {
    logLimited("rounds-failed", ROUNDS_FAILED);
  }
}

/** Fixed text: no id, no record, nothing from the error. */
const FRAME_FAILED =
  "[ownership] attached sessions could not be told that work changed hands; they reach it at their next poll.";

/**
 * Ask for the payload-free `ownership` frame on `/api/wake` (#2358 PR 3b-2d):
 * outside any MCP request context (the sink arms a timer, which would
 * otherwise carry the caller's), in its own catch, so the caller's change
 * stands whatever the sink does. Unscoped until Phase 3 (ownership design
 * §9.4): every armed session is woken, and only the one the work is for, or
 * any that may claim it, finds it at its poll. Pull stays the backstop.
 */
export function sendOwnershipFrame(): void {
  try {
    runOutsideMcpContext(() => ownershipFrameSink());
  } catch {
    logLimited("frame-failed", FRAME_FAILED);
  }
}

/** Fixed text: no id, no record, nothing from the error. */
export const FRAME_WAITING_FAILED =
  "[ownership] whether work is waiting after a change of owner could not be read; no session was told.";

/**
 * Whether work waits on `documentId` for whoever holds it now, or for nobody
 * (#2358 PR 3b-2d): the waiting probe (the production probe, `documentWaiting`,
 * reads no owner: what a fresh reader would be handed, after every privacy
 * gate, so a Solo-held comment is never waiting), then the chat that follows
 * the document: a message a fresh reader would be handed, not carried over,
 * on this document and with no per-message owner. Read after the change, so
 * that chat's standing names the new holder, or the document's claim. Each
 * half in its own catch, read as false with one fixed, rate-limited line.
 */
export function workWaitingOnDocument(
  documentId: string,
  ownerId: string | undefined,
  owed?: readonly string[],
): boolean {
  try {
    if (waitingProbe(documentId, ownerId ?? "")) return true;
  } catch {
    logLimited("frame-waiting", FRAME_WAITING_FAILED);
  }
  try {
    for (const key of owed ?? chatSide.owedToFreshReader()) {
      if (carriedOver.has(key)) continue;
      const facts = chatSide.message(key);
      if (facts === undefined || facts.documentId !== documentId) continue;
      const standing = messageStanding(key, facts);
      if (standing.kind === "with-document") return true;
      if (standing.kind === "owned" && !standing.perMessage) return true;
      // A message loss naming the new holder (#2358 PR 5a-2) leaves the
      // message on its open document claimable per message by the others.
      if (standing.kind === "per-message" && facts.documentOpen) return true;
    }
  } catch {
    logLimited("frame-waiting", FRAME_WAITING_FAILED);
  }
  return false;
}

/**
 * Whether messages whose per-message owner just went (a lapse, a deleted
 * record, the re-owe retry, the end of presence) or that presence alone held
 * leave work waiting for a session other than Tandem's Claude, or for nobody
 * (#2358 PR 3b-2d; ownership design §4.4): one of `keys` a fresh reader would
 * be handed, not carried over, whose standing now is another record's (it
 * follows a document that record holds), the claim of an open unowned
 * document, or claimable per message. A message now Tandem's Claude's is the
 * message forward's (`messageOwnerChanged`), and a local-period one nobody's.
 * A poll's undo of its own take (`dropChatOwners`) does not come here: that
 * restores the state before the poll, whose caller is the one asking. Reads
 * the fresh reader's set once. In its own catch: false, one fixed line.
 */
export function frameOwedForMessages(keys: readonly string[]): boolean {
  try {
    const owed = new Set(chatSide.owedToFreshReader());
    for (const key of keys) {
      if (!owed.has(key) || carriedOver.has(key)) continue;
      const facts = chatSide.message(key);
      if (facts === undefined) continue;
      const standing = messageStanding(key, facts);
      if (standing.kind === "none") continue;
      if (standing.kind === "owned" && standing.ownerId === TANDEM_OWNER_ID) continue;
      return true;
    }
  } catch {
    logLimited("frame-waiting", FRAME_WAITING_FAILED);
  }
  return false;
}

const WAKE_FAILED =
  "[ownership] Tandem's Claude could not be woken for work it took back at its run start; it reaches the work at its next look.";

export const FAILED_BIND_WAKE_FAILED =
  "[ownership] Tandem's Claude's unbound run could not be woken for work its failed bind left unowned; a session reaches the work at its next poll.";

/**
 * The supervisor's `requestWake` through the sink (the run start's wake, and
 * the failed-bind wake), outside any MCP request context, in its own catch.
 */
export function wakeTandem(failed: string = WAKE_FAILED): void {
  try {
    runOutsideMcpContext(() => requestWakeSink());
  } catch {
    logLimited("wake-failed", failed);
  }
}

/**
 * The reopen round (#2358 PR 3b-2b5): if `documentId` was closed this run
 * and this is the first sign of its reopen (a user open's default rule, or
 * the first entry written for it), its items still owed open its delivery
 * round again ({@link openOwedRounds}: none when nothing is owed). The close
 * dropped that round, and the close's handover owed again what its holder
 * was handed. A reopen wakes nobody by itself (Bryan's pick 1; `user-open`
 * is dropped in `startOrWake`). Chat rounds survive a close.
 */
export function noteReopened(documentId: string): void {
  if (reopenRoundOwed.delete(documentId)) openOwedRounds([documentId], []);
}

/**
 * Run `apply` at `documentId`'s turn in its queue, only if it then still has
 * no entry and, when the turn was deferred behind a running operation, is
 * still open (a deferred move must not give a closed document an entry). An
 * idle queue runs it at once, synchronously. A deferred throw is logged.
 */
export function atTurnWhileUnowned(documentId: string, what: string, apply: () => void): void {
  let deferred = false;
  runWhenDocIdle(
    documentId,
    () => {
      if (ownerByDoc.has(documentId)) return;
      if (deferred && ![...openDocumentIds()].includes(documentId)) return;
      apply();
    },
    (err) => logLimited(`throw:${what}`, `[ownership] ${what} failed: ${errorText(err)}`),
  );
  deferred = true;
}

/**
 * The chat Tandem's Claude held by presence alone (#2358 PR 3b-2b4c;
 * ownership design §7.2): each unhandled, non-local-period user message that
 * is doc-less or on a closed document, has no per-message owner whose record
 * exists, and was not carried over. Read once presence has ended, from the
 * facts alone (`messageStanding` would no longer name Tandem's Claude).
 * Never throws: a failed read re-owes nothing.
 */
export function presenceOnlyChat(): string[] {
  try {
    return chatSide.unhandledKeys().filter((key) => {
      if (carriedOver.has(key)) return false;
      const own = ownerByMessage.get(key);
      if (own && records.has(own.ownerId)) return false;
      const facts = chatSide.message(key);
      if (facts === undefined || facts.localPeriod) return false;
      return facts.documentId === undefined || !facts.documentOpen;
    });
  } catch {
    logLimited("chat-reowe-failed", CHAT_REOWE_FAILED);
    return [];
  }
}

/** The unanswered user chat the `tandem` record owns. Never throws. */
export function unansweredTandemChat(): string[] {
  try {
    return chatSide.unhandledKeys().filter((key) => {
      if (carriedOver.has(key)) return false;
      const facts = chatSide.message(key);
      if (facts === undefined) return false;
      const standing = messageStanding(key, facts);
      return standing.kind === "owned" && standing.ownerId === TANDEM_OWNER_ID;
    });
  } catch {
    logLimited("chat-reowe-failed", CHAT_REOWE_FAILED);
    return [];
  }
}

/** Whether take-back moves `documentId` now: nobody holds it, or another record holds it `claimed`. */
export function takeBackApplies(documentId: string): boolean {
  const entry = ownerByDoc.get(documentId);
  return entry === undefined || (entry.kind === "claimed" && entry.ownerId !== TANDEM_OWNER_ID);
}

/**
 * The Solo-release check (#2358 PR 3b-2b4b; ownership design §8.3 "Leaving
 * Solo"): the release route verified the room reads Tandem, so work held in
 * Solo may now be waiting. Forwarded to the supervisor's start-or-wake as
 * `solo-release`; it drops the call while Off or refused by the licence, and
 * its pass asks the whole waiting decision first. Flag off: nothing.
 */
export function noteSoloReleased(): void {
  if (!ownershipEnabled()) return;
  try {
    runOutsideMcpContext(() => startOrWakeSink("solo-release"));
  } catch {
    logLimited("forward-failed", FORWARD_FAILED);
  }
}

/** Fixed text: no id, no record, nothing from the error. */
const STRANDED_FAILED =
  "[ownership] whether a failed bind left work stranded could not be read; the unbound run was not woken.";

/**
 * Whether work waits that a session other than Tandem's Claude may claim
 * (#2358 PR 3b-2b5, the failed-bind wake): an open document nobody holds
 * with items a fresh reader would be handed (the waiting probe, read for no
 * owner, after every privacy gate), or a user chat message a fresh reader
 * would be handed, not carried over, that follows such a document or is
 * claimable per message. Each half in its own catch: false, one fixed line.
 */
export function strandedWorkWaiting(): boolean {
  try {
    for (const documentId of [...openDocumentIds()]) {
      if (readEntry(documentId) === undefined && waitingProbe(documentId, "")) return true;
    }
  } catch {
    logLimited("stranded-waiting", STRANDED_FAILED);
  }
  try {
    for (const key of chatSide.owedToFreshReader()) {
      if (carriedOver.has(key)) continue;
      const facts = chatSide.message(key);
      if (facts === undefined) continue;
      const standing = messageStanding(key, facts);
      if (standing.kind === "with-document" || standing.kind === "per-message") return true;
    }
  } catch {
    logLimited("stranded-waiting", STRANDED_FAILED);
  }
  return false;
}

/**
 * The messages a document's Release or Assign moves with it (#2358 PR 5a-2;
 * ownership design §7.2: "Once D is open again, Bryan's Assign or Release of
 * D also moves the unanswered messages whose per-message owner came from D's
 * close"): each unanswered message whose per-message owner has origin
 * `close` and names this document loses that owner, so it follows the
 * document again, to its new holder (or its claim, when it goes unowned).
 * Two halves around the document's `setDocOwner`, both at its turn:
 *
 * - **{@link closeDerivedChat}, before it**: picks the messages and runs the
 *   chat handover (ownership design §6.5) for those whose owner changes
 *   (`nextOwnerId` is the document's holder after the control, undefined for
 *   none): their chat entries retired, marked unread, their
 *   acknowledgements superseded. If the re-owe throws, it throws before
 *   the document moves and the route answers 500. A failure after it (the
 *   document's write found unwritten) also answers 500, with these messages
 *   already re-owed: they are marked unread and handed again at the next
 *   poll, which is the re-owe's ordinary effect, not a lost change.
 * - **{@link moveCloseDerivedChat}, after it**: drops their owners, then
 *   step 5 for the ones that changed ({@link wakeForMovedMessages}). After,
 *   so the document's own handover (which re-owes only chat with no
 *   per-message owner) does not re-owe a message whose close-given owner is
 *   the document's next holder: such a message only stops being owned per
 *   message, and nothing is re-owed or woken for it.
 *
 * No message loss is recorded: ownership design §10.2 records one for a
 * Release or Assign **of a message**, and this moves the messages with their
 * document (decided in 5a-2, stated in ADR-054). A handled message keeps its
 * owner (it is answered).
 */
export function closeDerivedChat(
  documentId: string,
  nextOwnerId: string | undefined,
): { keys: string[]; changing: string[] } {
  const handled = ownerByMessage.size > 0 ? handledKeysOrNone() : new Set<string>();
  const keys: string[] = [];
  for (const [key, owner] of ownerByMessage) {
    if (owner.origin !== "close" || owner.closedDocumentId !== documentId) continue;
    if (handled.has(key)) continue;
    keys.push(key);
  }
  const changing = keys.filter((key) => ownerByMessage.get(key)?.ownerId !== nextOwnerId);
  if (changing.length > 0 && !reOweChat(changing)) throw new Error(CONTROL_REOWE_FAILED);
  return { keys, changing };
}

/** Fixed text: no id, no record, nothing from the error. */
const STEP5_CHAT_FAILED =
  "[ownership] the chat that follows a document could not be read at its change of owner; it is read as nothing waiting.";

/**
 * Step 5's question (#2358 PR 3b-2b1b-chat-step5; ownership design §8.5): is
 * work waiting for `ownerId` on `documentId`, which a change has just given
 * to Tandem's Claude? Called only from step 5 of {@link setDocOwner}, after
 * the handover's re-owe, so chat it has just owed again counts.
 *
 * The waiting probe first, called exactly as step 5 called it before (a
 * throw from it is not caught here and reaches `setDocOwner`'s `total`). Only
 * when it answers false, the chat that follows the document:
 * {@link tandemChatWaiting} keeping a message only when it names this
 * document and its standing is not per message. A doc-less message, a
 * message on another document, and a message on this one with a per-message
 * owner (even Tandem's Claude's) are not counted at this document's change;
 * `tandemWorkWaiting` counts the ones Tandem's Claude owns. The chat half has
 * its own catch: a throw reads it as false and logs one fixed, rate-limited
 * line with no id and no error text. No licence term, on purpose: refusal is
 * the supervisor's, at the call. Writes nothing.
 */
export function waitingAtDocumentChange(documentId: string, ownerId: string): boolean {
  if (waitingProbe(documentId, ownerId)) return true;
  // The chat half answers for Tandem's Claude only (`tandemChatWaiting`'s
  // owner filter); step 5 asks only for it, and any other owner reads false.
  if (ownerId !== TANDEM_OWNER_ID) return false;
  try {
    return tandemChatWaiting(
      (_key, facts, standing) => facts.documentId === documentId && standing.perMessage === false,
    );
  } catch {
    logLimited("waiting-step5-chat", STEP5_CHAT_FAILED);
    return false;
  }
}

/** Fixed text: no id, no record, nothing from the error. */
const FACTS_FAILED =
  "[ownership] the launcher's facts could not be read; the published state reads no launcher.";

export function readLauncherFacts(): LauncherFacts | undefined {
  try {
    return launcherFactsSource() ?? undefined;
  } catch {
    logLimited("facts-failed", FACTS_FAILED);
    return undefined;
  }
}

/** Fixed text: no id, no record, nothing from the error. */
const OLDEST_WAITING_FAILED =
  "[ownership] a document's oldest waiting item could not be read; it is read as nothing waiting.";

export function oldestWaiting(documentId: string): number | null {
  try {
    const at = oldestWaitingProbe(documentId);
    return typeof at === "number" && Number.isFinite(at) ? at : null;
  } catch {
    logLimited("oldest-waiting-failed", OLDEST_WAITING_FAILED);
    return null;
  }
}

/**
 * Whether some record that can take a document now ({@link canTakeNow}) may
 * claim `documentId`, which nobody holds: its standing allows a claim (a
 * record, no blocking loss, and for Tandem's Claude present). The queue's
 * busy state is not read, so a running write does not flicker the hint.
 */
export function attachedRecordCouldClaim(documentId: string): boolean {
  for (const record of records.values()) {
    if (!canTakeNow(record)) continue;
    const standing = standingOf(documentId, record.ownerId, undefined);
    if (standing.ok && !standing.holds && standing.claim !== null) return true;
  }
  return false;
}

export const NO_CHAT_STATE: ChatPublishState = Object.freeze({
  owners: Object.freeze({}),
  waitingByDocument: new Map<string, number>(),
  chatWaiting: false,
  chatStale: false,
});

/**
 * The clock's start for the message under `key` whose holder is `holder` now
 * ({@link messageClock}): kept while the holder is the one last seen or
 * nobody (which keeps the last holder seen), restarted at `now` when a holder
 * is there and differs from the last one seen (null included: a first
 * claim), adopted without a restart after a handover (which already
 * restarted it), and `arrival` for a message first seen.
 */
export function tickMessageClock(
  key: string,
  holder: string | null,
  arrival: number,
  now: number,
): number {
  const clock = messageClock.get(key);
  if (clock === undefined) {
    messageClock.set(key, { since: arrival, holder });
    return arrival;
  }
  if (clock.holder === undefined) {
    messageClock.set(key, { since: clock.since, holder });
    return clock.since;
  }
  if (holder === null || holder === clock.holder) return clock.since;
  messageClock.set(key, { since: now, holder });
  return now;
}

/** Tests only: each message's clock, by chat key. */
export function messageClocksForTests(): Array<[string, number]> {
  return [...messageClock].map(([key, clock]) => [key, clock.since]);
}
