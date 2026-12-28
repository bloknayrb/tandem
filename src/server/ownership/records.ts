/**
 * Records and what hangs on them: resolving a transport's record, polls and presence stamps, grace
 * and retry timers, answerers, carried-over chat, labels and the owners list, and the waiting
 * reads for Tandem's Claude.
 *
 * One layer of `src/server/ownership/` (the list is in `types.ts`): it imports only layers
 * above it.
 */
import type {
  PresenceBy,
  PublishedChatHeldBy,
  PublishedChatReleaseTo,
} from "../../shared/ownership-published.js";
import { CLAUDE_DESKTOP_CLIENT_NAME, claudeIdKey } from "../mcp/transport-registry.js";
import { ownershipEnabled } from "../ownership-flag.js";
import type { MessageStanding, OwnerListing, ToolOwnerLabel } from "./decision-types.js";
import {
  chatFaultForTests,
  chatSide,
  logLimited,
  ownChildCheck,
  ownSpawnSource,
  requestChatPublish,
  requestPublish,
  seqSource,
  total,
} from "./seams.js";
import { lostMessage, messageStanding, readEntry, viewOf } from "./standing.js";
import {
  answererByItem,
  CHAT_READ_FAILED,
  carriedOver,
  chatAnswerer,
  displayKindOf,
  guardsTandem,
  handedByRecord,
  handledKeysOrNone,
  isAttached,
  isTandemPresent,
  lossByMessage,
  MAX_THREAD_REPLY_WRITES,
  messageClock,
  ownerByDoc,
  ownerByMessage,
  records,
  reOweRetries,
  replierByRow,
  threadRepliesByRecord,
} from "./state.js";
import {
  type ChatMessageFacts,
  CLAUDE_CODE_CLIENT_NAME,
  type HolderView,
  type OwnerRecord,
  type OwnSpawn,
  type RecordKind,
  TANDEM_OWNER_ID,
  type ThreadReplyWrite,
} from "./types.js";

/** Calls of `recordHoldsState`, for a test that counts a poll's work (R0.7, item 15). */
let recordHoldsStateCalls = 0;

export function resetRecordHoldsStateCallsForTests(): void {
  recordHoldsStateCalls = 0;
}

/**
 * Which record an MCP transport belongs to, from what its `initialize` carried (ownership design
 * §3.1 rules 0–3). Rule 0 (#2358 PR 3b-2b3a) applies only while the own-spawn seam is set ({@link
 * setOwnSpawnSource}); unset, the answer is exactly rules 1–3, and `bound` is ignored. Under rule
 * 0: a transport whose bind to the current spawn was confirmed is `tandem`; one that did not bind
 * but carries the current spawn's session id is that spawn's `unbound-child` record (`spawn:<n>`,
 * one per spawn, so a resumed spawn with the same id gets a new one); one carrying any other id a
 * child of Tandem's ever used is a `child-private` record of its own (`private:<Mcp-Session-Id>`).
 * Nothing but a confirmed bind is ever `tandem`. **Pure**: it creates nothing.
 * `noteTransportRegistered` creates the record once the transport is actually in the registry, so a
 * record cannot be removed in the window between the two (the registry's `add` awaits an LRU
 * eviction first). Undefined only while the flag is off; flag-on it is total.
 */
export function resolveTransportRecord(identity: {
  mcpSessionId: string;
  claudeSessionId?: string;
  clientId?: string;
  /** The bind outcome: confirmed bound to the current spawn (rule 0 only). */
  bound?: boolean;
}): { ownerId: string; recordKind: RecordKind } | undefined {
  if (!ownershipEnabled()) return undefined;
  const byTransport = { ownerId: `http:${identity.mcpSessionId}`, recordKind: "http" as const };
  return total("resolveTransportRecord", byTransport, () => {
    if (ownSpawnSource !== undefined) {
      const ruleZero = ownSpawnRecord(ownSpawnSource, identity);
      if (ruleZero) return ruleZero;
    }
    if (identity.claudeSessionId !== undefined) {
      return { ownerId: `claude:${claudeIdKey(identity.claudeSessionId)}`, recordKind: "claude" };
    }
    if (identity.clientId !== undefined) {
      return { ownerId: `bridge:${identity.clientId}`, recordKind: "bridge" };
    }
    return byTransport;
  });
}

/** Rule 0's answer, or undefined to fall through to rules 1–3. */
function ownSpawnRecord(
  source: () => OwnSpawn | null,
  identity: { mcpSessionId: string; claudeSessionId?: string; bound?: boolean },
): { ownerId: string; recordKind: RecordKind } | undefined {
  if (identity.bound === true) return { ownerId: TANDEM_OWNER_ID, recordKind: "tandem" };
  if (identity.claudeSessionId === undefined) return undefined;
  const key = claudeIdKey(identity.claudeSessionId);
  const spawn = source();
  if (spawn !== null && claudeIdKey(spawn.sessionId) === key) {
    return { ownerId: `spawn:${spawn.n}`, recordKind: "unbound-child" };
  }
  if (ownChildCheck?.(identity.claudeSessionId) === true) {
    return { ownerId: `private:${identity.mcpSessionId}`, recordKind: "child-private" };
  }
  return undefined;
}

/** Record that `ownerId` polled its inbox. A no-op for an unknown id. */
export function noteRecordPoll(ownerId: string | undefined): void {
  if (!ownershipEnabled() || ownerId === undefined) return;
  const record = records.get(ownerId);
  if (!record) return;
  record.lastPollAt = Date.now();
  // A check-in republishes at once (#2358 PR 5a-3; Bryan, 2026-11-24:
  // "Republish on check-in"), so a "not-checking-in" flag clears without
  // waiting for the tick. After the poll time is recorded, before the handler
  // runs: the republish is a microtask later, so it reads this time, and a
  // claim the poll then makes asks its own through step 4. Only the
  // documents this record holds are recomputed (Bryan, 2026-11-24:
  // "Recompute own docs (Recommended)"): `lastPollAt` is read by nothing
  // published but its own holder's stale flag. None held, nothing asked here.
  // The documents the poll acknowledges items on are asked separately, by the
  // delivery registry's acknowledgement listener (`ownership-publish.ts`'s
  // `onAckChanged`), since an acknowledgement moves their waiting whoever
  // holds them. Coalesced, written only where something changed.
  const held = heldDocumentIds(ownerId);
  if (held.length > 0) requestPublish(held);
}

/** The record for `ownerId`, or undefined. */
export function getOwnerRecord(ownerId: string): Readonly<OwnerRecord> | undefined {
  return records.get(ownerId);
}

/**
 * Whether a record holds anything a lapse must move out (ownership design §3.4). **The one place a
 * later PR adds per-record state that a lapse must move out.** The chat owners PR adds per-message
 * owners, counted **only while their message is not handled** (one predicate for held state, read
 * through the chat side's `handledKeys`: since the posts PR, a final reply's `replyTo` or
 * `settles`, never an acknowledgement): a handled message never keeps a record alive and never
 * re-arms a grace. A carried-over message (R0.1) is never counted, judged from the boot's set. The
 * cost is one read of the chat rows per call, and only for a record that owns a message per
 * message, so the detached cap's ranking reads at most records times chat rows. Change notices are
 * per-record state that is NOT counted here and that a lapse does not move (Ruling 6 of the
 * change-notice PR): a record whose only state is queued notices is deleted, and ranked under the
 * detached cap, as one holding nothing is, and its notices go with it. Loss records are per
 * document (`lossByDoc`) and a lapse moves none, so they are not counted here either. A detached
 * record that holds state always has a grace running, even after an earlier lapse, so whatever it
 * picked up since is returned in turn; a record that holds none is not re-armed. It never decides
 * whether a record is kept: a lapse moves the state out, and a record with no registered transport
 * is then deleted. `tests/server/ownership-records.test.ts` pins `OwnerRecord`'s keys against this,
 * so a new field fails until someone decides whether it counts here.
 */
export function recordHoldsState(record: OwnerRecord): boolean {
  recordHoldsStateCalls++;
  for (const entry of ownerByDoc.values()) {
    if (entry.ownerId === record.ownerId) return true;
  }
  let handled: ReadonlySet<string> | undefined;
  for (const [key, owner] of ownerByMessage) {
    if (owner.ownerId !== record.ownerId || carriedOver.has(key)) continue;
    handled ??= handledKeysOrNone();
    // Only a live user row counts: an owner whose row is gone holds nothing,
    // even if a delete never reached `forgetChatMessageOwners` (R3.6).
    if (!handled.has(key) && rowStillOwed(key)) return true;
  }
  return false;
}

/** Whether `key` is still a user row that is not local-period chat (a failed read counts it). */
function rowStillOwed(key: string): boolean {
  try {
    const facts = chatSide.message(key);
    return facts !== undefined && !facts.localPeriod;
  } catch {
    logLimited("chat-handled-failed", CHAT_READ_FAILED);
    return true;
  }
}
export const CHAT_REOWE_FAILED =
  "[ownership] a chat message's owner changed but it could not be marked unread again; the session that may answer it now may not be handed it until it changes again";
export const CHAT_CLOSE_FAILED =
  "[ownership] a document's tab closed but its unanswered chat could not be given an owner; that chat follows the default rule";

export function isBuiltin(record: OwnerRecord): boolean {
  return record.recordKind === "tandem" || record.recordKind === "local";
}

export function clearGrace(record: OwnerRecord): void {
  if (record.graceTimer !== undefined) clearTimeout(record.graceTimer);
  record.graceTimer = undefined;
  record.graceArmedAt = undefined;
}

/** Forget a record's pending re-owe retry and its count. */
export function clearReOweRetry(ownerId: string): void {
  const retry = reOweRetries.get(ownerId);
  if (retry?.timer !== undefined) clearTimeout(retry.timer);
  reOweRetries.delete(ownerId);
}

export const REOWE_RETRIES_SLOWED =
  "[ownership] a lapsed session's unanswered chat could not be marked unread again after several tries; Tandem keeps retrying, less often";

/** The chat side's re-owe, in its own catch (fixed log text). Returns whether it ran without throwing. */
export function reOweChat(keys: readonly string[]): boolean {
  try {
    chatFaultForTests?.("re-owe");
    chatSide.reOwe(keys);
    // #2358 PR 5d: a handover restarts the message's pickup and stall clock
    // (ownership design §6.5), whoever holds it next.
    const now = Date.now();
    for (const key of keys) messageClock.set(key, { since: now, holder: undefined });
    requestChatPublish();
    return true;
  } catch {
    logLimited("chat-reowe-failed", CHAT_REOWE_FAILED);
    return false;
  }
}

/** Remember that `ownerId` was handed `keys` by a poll that returned. */
/** Remember that `ownerId` was handed `keys`; push onto `added` the ones it had not been handed before. */
export function noteHanded(ownerId: string, keys: readonly string[], added: string[]): void {
  if (keys.length === 0 || !records.has(ownerId)) return;
  let set = handedByRecord.get(ownerId);
  if (!set) {
    set = new Set();
    handedByRecord.set(ownerId, set);
  }
  for (const key of keys) {
    if (set.has(key)) continue;
    set.add(key);
    added.push(key);
  }
}

/**
 * The chat side tells this module that chat rows were deleted (Clear chat,
 * or any other delete): their per-message owners and "handed" memory go
 * (R3.6), and (the posts PR) their chat answerers, their place in the
 * carried-over set, and, for a reply row, who wrote it. Wired at boot through
 * `chat-row-deletions.ts`, so neither `ctrl-chat.ts` nor `session/manager.ts`
 * imports this module. Nothing is re-owed: the message is gone. A delete by a
 * client connection that the server undoes never reaches here (R4.2), so the
 * row comes back with all of it. Never throws.
 */
export function forgetChatMessageOwners(keys: Iterable<string>): void {
  if (!ownershipEnabled()) return;
  total("forgetChatMessageOwners", undefined, () => {
    for (const key of keys) {
      ownerByMessage.delete(key);
      lossByMessage.delete(key);
      for (const set of handedByRecord.values()) set.delete(key);
      chatAnswerer.delete(key);
      carriedOver.delete(key);
      replierByRow.delete(key);
      messageClock.delete(key);
    }
  });
}

/**
 * Take the boot's carried-over set (the posts PR, R0.1): `restoreCtrlSession`
 * calls this once, right after the CTRL session's rows are restored, with a
 * thunk that lists the restored user rows that are `read` and not handled.
 * The thunk is called only with ownership on, so a dark boot takes no set and
 * scans nothing. The set replaces any earlier one and is fixed for the run.
 * Never throws: a failed capture leaves the set empty (the chat owners PR's
 * behaviour for those rows) and is logged.
 */
export function captureCarriedOverChat(candidates: () => readonly string[]): void {
  if (!ownershipEnabled()) return;
  total("captureCarriedOverChat", undefined, () => {
    carriedOver.clear();
    for (const key of candidates()) carriedOver.add(key);
  });
}

/**
 * Whether a client connection's changes to the CTRL chat map are undone (the
 * posts PR, R4.5): with ownership on, yes. `src/server/index.ts` wires it into
 * `chat-client-writes.ts`, so `ctrl-chat.ts` learns it without importing the
 * flag.
 */
export function undoClientChatWrites(): boolean {
  return ownershipEnabled();
}

/**
 * Whether delivery rounds are keyed by document and by message (the
 * delivery-rounds PR; design §6.7): with ownership on, yes. `src/server/index.ts`
 * wires it into `events/delivery-state.ts`'s round seam, so `events/` learns
 * it without importing the flag.
 */
export function keyedDeliveryRounds(): boolean {
  return ownershipEnabled();
}

/**
 * The record holding `documentId` when it is not `callerId`, as a view; null
 * when the caller holds it or nobody does. For the two owner-only reads
 * (`tandem_switchDocument`, a write-mode `tandem_status` focus), which never
 * claim. A reader: an entry whose record is gone reads as nobody's and is
 * left as it is.
 */
export function otherHolderOf(
  documentId: string,
  callerId: string,
): { holder: HolderView | null } | null {
  const entry = readEntry(documentId);
  if (!entry || entry.ownerId === callerId) return null;
  return { holder: viewOf(entry.ownerId) };
}

/**
 * The ids of the documents `ownerId` holds. A reader: an entry whose record is
 * gone holds nothing (`readEntry`'s rule), so an id with no record is told it
 * holds nothing.
 */
export function heldDocumentIds(ownerId: string): string[] {
  const held: string[] = [];
  if (!records.has(ownerId)) return held;
  for (const [documentId, entry] of ownerByDoc)
    if (entry.ownerId === ownerId) held.push(documentId);
  return held;
}

/**
 * The owner label `tandem_getAnnotations`, `tandem_listDocuments` and
 * `tandem_switchDocument` carry for `documentId` (#2358 PR 5c; ownership
 * design §5.7), or undefined while ownership is off, so a dark tool output
 * gains no key. Null when nobody holds
 * the document (an entry whose record is gone reads as unowned, `readEntry`'s
 * rule, as the published fields do). `you` is the holder's owner id compared
 * with the caller's, never a guess from the label; a caller with no owner id
 * is never `you`. Never an owner id, handle or session id (ownership design
 * §10.3). A reader: it writes nothing, and never throws (a failure reads as
 * unowned, as `publishedOwnerFields` does).
 */
export function toolOwnerLabel(
  documentId: string,
  callerId: string | undefined,
): ToolOwnerLabel | null | undefined {
  if (!ownershipEnabled()) return undefined;
  return total("toolOwnerLabel", null as ToolOwnerLabel | null, () => {
    const entry = readEntry(documentId);
    if (entry === undefined) return null;
    const record = records.get(entry.ownerId) as OwnerRecord;
    return {
      label: record.label,
      displayKind: displayKindOf(record),
      kind: entry.kind,
      you: callerId !== undefined && entry.ownerId === callerId,
    };
  });
}

/** The live record carrying `label`, or undefined. Labels are unique among live records. */
export function recordByLabel(label: string): OwnerRecord | undefined {
  for (const record of records.values()) if (record.label === label) return record;
  return undefined;
}

/**
 * Whether a record can be given a document now (ownership design §10.2,
 * `canTake`): Tandem's Claude only while present; stdio's one `local` record
 * whenever it exists; any other record only while it is attached and has not
 * lapsed, so a session in its grace (just disconnected) is never handed a
 * document it is about to drop (story OWN-CTL-10).
 */
export function canTakeNow(record: OwnerRecord): boolean {
  if (record.recordKind === "tandem") return isTandemPresent();
  if (record.recordKind === "local") return true;
  return record.lapsed !== true && isAttached(record.ownerId);
}

/**
 * The owners list (ownership design §10.1): every attached record, and
 * Tandem's Claude while present, in no promised order. Empty while ownership
 * is off. A reader: it writes nothing.
 */
export function ownersList(): OwnerListing[] {
  if (!ownershipEnabled()) return [];
  return total("ownersList", [] as OwnerListing[], () => {
    const listed: OwnerListing[] = [];
    for (const record of records.values()) {
      if (!canTakeNow(record)) continue;
      listed.push({
        label: record.label,
        displayKind: displayKindOf(record),
        holds: heldDocumentIds(record.ownerId),
        canTake: true,
      });
    }
    return listed;
  });
}

/**
 * How the user's controls see one unanswered, non-local-period user message
 * (#2358 PR 5d; ownership design §7.1, §10.2): the one reading
 * {@link controlMessageOwner} decides from and {@link chatPublishState}
 * publishes, so the pickup row's Assign and Release (PR 5e) cannot be offered
 * where the route would refuse them, or hidden where it would act.
 *
 * - `heldBy`: `message` (its own per-message owner), `document` (it follows
 *   its open document: held by the document's holder or claimable with it;
 *   the route answers `follows-document`), `presence` (doc-less or on a
 *   closed document, Tandem's Claude's while present), `none` (claimable on
 *   its own, or carried over from before a restart).
 * - `holder`: the owner id that holds it now, if any.
 * - `perMessageOwner`: its per-message owner, if any: Release applies.
 *
 * A carried-over message has no owner and is handed to nobody (the posts
 * PR's R0.1), so it reads `none` whatever §7.1's table would say. Pure.
 */
export function messageControl(
  key: string,
  facts: ChatMessageFacts,
): {
  heldBy: PublishedChatHeldBy;
  holder?: string;
  perMessageOwner?: string;
  releaseTo?: PublishedChatReleaseTo;
} {
  if (carriedOver.has(key)) return { heldBy: "none" };
  const standing = messageStanding(key, facts);
  const followsDocument =
    facts.documentId !== undefined &&
    facts.documentOpen &&
    (standing.kind === "with-document" || (standing.kind === "owned" && !standing.perMessage));
  if (standing.kind !== "owned") return { heldBy: followsDocument ? "document" : "none" };
  if (standing.perMessage) {
    return {
      heldBy: "message",
      holder: standing.ownerId,
      perMessageOwner: standing.ownerId,
      releaseTo: releaseDestination(messageStanding(key, facts, { lost: standing.ownerId })),
    };
  }
  return { heldBy: followsDocument ? "document" : "presence", holder: standing.ownerId };
}

/**
 * Where a Release leaves a message (#2358 PR 5e; Bryan, 2026-11-24, "Yes, say
 * where (Recommended)"), from the standing {@link messageStanding} reads with
 * the per-message owner dropped and its loss recorded: Tandem's Claude
 * holding it (by presence or by its document), another session's document it
 * then follows, or nobody. Pure.
 */
export function releaseDestination(after: MessageStanding): PublishedChatReleaseTo {
  if (after.kind !== "owned") return "unassigned";
  return after.ownerId === TANDEM_OWNER_ID ? "tandem-claude" : "document";
}

/**
 * Whether Tandem's Claude, present, may take the message under `key` (#2358,
 * the stale-chat Start flip-blocker row; ownership design §7.1, §10.2): what
 * the poll's `chatScopeOf` would answer a present Tandem's Claude (it owns
 * the message, or may take or claim it), read through the same
 * {@link messageStanding} and {@link lostMessage}. The composer's Start that
 * reads it is offered while Tandem's Claude is not running, and a Start is
 * what makes it present; the answer does not depend on presence, because
 * presence changes only whether a message with no per-message owner and no
 * open document reads as Tandem's Claude's (`owned`) or as claimable per
 * message, and both answer `!lostMessage` for Tandem's Claude here. So it is
 * false for a message whose loss names Tandem's Claude (the user Released it
 * from Tandem's Claude, or Assigned it away from it to a session that still
 * holds it; a lapse of that session ends the loss, and so gives it back),
 * for one another record holds per message or by its open document, for a
 * carried-over message (no poll hands it to anyone) and for local-period
 * chat. A message that follows an open document nobody holds answers from
 * the message alone: the poll's document half (its snapshot's `may-claim`:
 * an idle queue, no loss of the document) is transient and nothing
 * republishes when it changes, and a Start's presence gives such a document
 * to Tandem's Claude by the default rule ({@link noteTandemPresence}), which
 * ends any loss of it. Pure.
 */
export function tandemMayTakeMessage(key: string, facts: ChatMessageFacts): boolean {
  if (carriedOver.has(key)) return false;
  const standing = messageStanding(key, facts);
  switch (standing.kind) {
    case "none":
      return false;
    case "owned":
      return standing.ownerId === TANDEM_OWNER_ID;
    case "with-document":
    case "per-message":
      return !lostMessage(key, TANDEM_OWNER_ID);
  }
}

/** Fixed text: no id, no record, nothing from the error. */
export const DOCUMENT_HALF_FAILED =
  "[ownership] the document half of waiting could not be computed; it is read as nothing waiting.";
export const CHAT_HALF_FAILED =
  "[ownership] the chat half of waiting could not be computed; it is read as nothing waiting.";

/**
 * Whether some user chat message is waiting for Tandem's Claude and accepted
 * by `select` (Ruling K applied to chat): a key the chat side says a fresh
 * reader would be handed if it may have it, that is not carried over, and
 * whose standing is `owned` by Tandem's Claude (per message, by following a
 * document it holds, or doc-less or on a closed document while it is
 * present): what the poll's `chatScopeOf` answers `"owns"` for. Its
 * `"claim"` arm (chat following an open, unowned document) is
 * {@link claimableChatWaiting}'s (#2358 PR 3b-2b1b-claimable), asked only
 * while no other session is connected. `select` receives the facts because an
 * `owned` standing carries no document id. Unexported: `tandemWorkWaiting`
 * the step-5 composite (`waitingAtDocumentChange`) and the message forward's
 * admit (`messageOwnerChanged`, 3b-2b1c-b) call it. Synchronous; no Y.Doc, registry, read-stamp or
 * ownership write (the chat member resolves the control room with the
 * creating getter, which exists from boot). May throw: its callers
 * catch.
 */
export function tandemChatWaiting(
  select: (
    key: string,
    facts: ChatMessageFacts,
    standing: Extract<MessageStanding, { kind: "owned" }>,
  ) => boolean,
): boolean {
  for (const key of chatSide.owedToFreshReader()) {
    if (carriedOver.has(key)) continue;
    const facts = chatSide.message(key);
    if (facts === undefined) continue;
    const standing = messageStanding(key, facts);
    if (standing.kind !== "owned" || standing.ownerId !== TANDEM_OWNER_ID) continue;
    if (select(key, facts, standing)) return true;
  }
  return false;
}

export const OPEN_DOCUMENTS_FAILED =
  "[ownership] the open documents could not be read for waiting; no unheld document is counted.";

/**
 * "Another session is connected" (#2358 PR 3b-2b1b-claimable; the brief's
 * ruling): some record that is not built in (`tandem`, or `local`, the
 * stdio-mode record), has not lapsed, and whose self-reported client name is
 * not Claude Desktop's, whatever its kind (the kind comes from headers, the
 * name from `initialize`). A record that has not lapsed is attached or in its
 * grace (`recompute` arms a grace whenever it is not attached), so a gone
 * session counts for its grace, and one that never held a stream counts while
 * its transport is registered, then for its grace (up to about 37 minutes with
 * the idle reaper). A lapsed record stays lapsed until attached again, even if
 * it claims while detached: not connected. Tandem's own launched Claude counts
 * until its transports reach the `tandem` record (3b-2b3; flip-blocker row).
 * Rule 0's `unbound-child` and `child-private` records count (#2358 PR
 * 3b-2b3a; Bryan, 2026-11-23: "A --resume terminal counts"), which also
 * counts a stray unbound bridge of the current child (accepted in ADR-054).
 * Unlike the supervisor's `otherAiAttached` (#2196), which judges registry
 * entries by session id and a 60-second recency. Pure.
 */
export function anotherSessionConnected(): boolean {
  for (const record of records.values()) {
    if (isBuiltin(record) || record.lapsed) continue;
    if (record.clientName === CLAUDE_DESKTOP_CLIENT_NAME) continue;
    return true;
  }
  return false;
}

/**
 * Whether some user chat message a fresh reader would be handed follows an
 * open document nobody holds that `claimable` accepts (#2358 PR
 * 3b-2b1b-claimable): the poll's `"claim"` arm, which {@link tandemChatWaiting}
 * does not count. A carried-over key is skipped, as there. Doc-less chat
 * claimable per message is not counted. May throw: its caller catches.
 */
export function claimableChatWaiting(claimable: (documentId: string) => boolean): boolean {
  for (const key of chatSide.owedToFreshReader()) {
    if (carriedOver.has(key)) continue;
    const facts = chatSide.message(key);
    if (facts === undefined) continue;
    const standing = messageStanding(key, facts);
    if (
      standing.kind === "with-document" &&
      !lostMessage(key, TANDEM_OWNER_ID) &&
      claimable(standing.documentId)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * How the caller's own record is described back to it, and the two facts the
 * refusal copy keys on (ownership design §3.1 rule 3, §5.3). Undefined for a
 * caller with no record.
 */
export function callerView(
  ownerId: string,
): (HolderView & { isTandem: boolean; isLegacyClaudeCode: boolean }) | undefined {
  const record = records.get(ownerId);
  if (!record) return undefined;
  return {
    label: record.label,
    displayKind: displayKindOf(record),
    isTandem: record.recordKind === "tandem",
    isLegacyClaudeCode:
      record.recordKind === "http" && record.clientName === CLAUDE_CODE_CLIENT_NAME,
  };
}

/**
 * #2167: whether a caller's activity on `documentId` is written, and its stamp (label and display
 * kind, never the owner id; design §10.3). Skipped while another record holds the document: the
 * editor shows only its holder's, and the one-value entry would lose that. Flag off or no owner:
 * written, unstamped.
 */
export function presenceStamp(
  caller: { readonly ownerId?: string } | undefined,
  documentId: string,
): { readonly show: boolean; readonly by?: PresenceBy } {
  const ownerId = caller?.ownerId;
  if (!ownershipEnabled() || ownerId === undefined) return { show: true };
  if (otherHolderOf(documentId, ownerId) !== null) return { show: false };
  const view = callerView(ownerId);
  return {
    show: true,
    ...(view ? { by: { label: view.label, displayKind: view.displayKind } } : {}),
  };
}

function answererKey(documentId: string, annotationId: string, item: string): string {
  return `${documentId}\n${annotationId}\n${item}`;
}

/**
 * Whether a record other than `callerId` already answered this item
 * (ownership design §5.5): its view (null when that record is gone), or
 * undefined when nobody did or the caller is the answerer.
 */
export function otherAnswererOf(
  documentId: string,
  annotationId: string,
  item: string,
  callerId: string,
): { holder: HolderView | null } | undefined {
  // A child record on Tandem's Claude's document is answered by the
  // ownership check's `unbound-child` row instead, which replaces this one.
  if (guardsTandem(readEntry(documentId), callerId)) return undefined;
  const answerer = answererByItem.get(answererKey(documentId, annotationId, item));
  if (answerer === undefined || answerer === callerId) return undefined;
  return { holder: viewOf(answerer) };
}

/** Make `callerId` the item's answerer, if it has none. */
export function recordAnswerer(
  documentId: string,
  annotationId: string,
  item: string,
  callerId: string,
): void {
  if (!ownershipEnabled()) return;
  const key = answererKey(documentId, annotationId, item);
  if (!answererByItem.has(key)) answererByItem.set(key, callerId);
}

/**
 * Remember that `callerId` wrote the accepted final thread reply `replyId`
 * (#2360; `owned-op.ts`' `noteFinalThreadReply`), with the registry's counter
 * now. Only with ownership on and for a caller with a record; past
 * {@link MAX_THREAD_REPLY_WRITES} the oldest is forgotten (its second step then
 * does not run, which fails safe). Never throws.
 */
export function recordThreadReplyWriter(
  callerId: string,
  documentId: string,
  annotationId: string,
  replyId: string,
): void {
  if (!ownershipEnabled() || !records.has(callerId)) return;
  total("recordThreadReplyWriter", undefined, () => {
    const writes = threadRepliesByRecord.get(callerId) ?? [];
    writes.push({ replyId, documentId, annotationId, seqAtAccept: seqSource() });
    if (writes.length > MAX_THREAD_REPLY_WRITES) {
      writes.splice(0, writes.length - MAX_THREAD_REPLY_WRITES);
    }
    threadRepliesByRecord.set(callerId, writes);
  });
}

/** A record's remembered final thread replies, as copies (tests). */
export function threadReplyWritesForTests(callerId: string): ThreadReplyWrite[] {
  return (threadRepliesByRecord.get(callerId) ?? []).map((w) => ({ ...w }));
}

/** Forget a removed annotation's answerers. */
export function forgetThreadAnswerers(documentId: string, annotationId: string): void {
  const prefix = answererKey(documentId, annotationId, "");
  for (const key of [...answererByItem.keys()]) {
    if (key.startsWith(prefix)) answererByItem.delete(key);
  }
}

/** How many times `recordHoldsState` has run since the last reset (R0.7, item 15). */
export function recordHoldsStateCallsForTests(): number {
  return recordHoldsStateCalls;
}
