/**
 * The shapes of ownership's answers: write decisions, take decisions, poll scope, the user's
 * controls and the published state.
 *
 * One layer of `src/server/ownership/` (the list is in `types.ts`): it imports only layers
 * above it.
 */
import type { PublishedChatOwners } from "../../shared/ownership-published.js";
import type {
  ChangeNotice,
  DisplayKind,
  HolderView,
  OwnershipKind,
  OwnershipRefusal,
  ThreadReplyWriteAtPoll,
} from "./types.js";

/** Where `callerId` stands on a document for a write, given the document's entry. */
export type WriteStanding =
  /** The caller holds it. */
  | { ok: true; holds: true }
  /**
   * Nobody holds it and the caller may write. `claim` is the kind the caller
   * would hold it as, or null for a caller that never holds a document (one
   * with no record: an entry for a record that does not exist could never
   * lapse).
   */
  | { ok: true; holds: false; claim: OwnershipKind | null }
  | OwnershipRefusal;

/** A write's claim of an unowned document, until the write's outcome is known. */
export interface PendingClaim {
  readonly documentId: string;
  readonly callerId: string;
}

/** What an inbox poll may do with a document (ownership design §6.2). */
export type InboxScope = "holds" | "may-claim" | "neither";

/**
 * Who owns a user chat message now (R3.1; ownership design §7.1), in order:
 * local-period chat has no owner and is never claimable; a per-message owner
 * wins, even on a document open again; a message on an open document follows
 * its holder, or is claimable with the document when it is unowned; a
 * doc-less message, or one on a closed document, is Tandem's Claude's while
 * it is present, otherwise claimable per message. **Pure.** `documentScope`
 * answers an open document's {@link InboxDocumentScope} for the caller (a
 * poll's snapshot, or a live read for a reply), `"closed"` when it is not open.
 */
export type MessageStanding =
  | { readonly kind: "none" }
  | { readonly kind: "owned"; readonly ownerId: string; readonly perMessage: boolean }
  | { readonly kind: "with-document"; readonly documentId: string }
  | { readonly kind: "per-message" };

/**
 * What one push-stream event names, for its narrowing (#2358 PR 4a): its
 * document, and for a user `chat:message` the message's key. The SSE writer
 * builds it from the event; this module never imports `events/`.
 */
export interface PushEventScope {
  readonly documentId?: string;
  /** The user chat message's key, for a `chat:message` event only. */
  readonly chatMessageKey?: string;
}

/**
 * What a poll may do with one chat message (R4.1): `"owns"` — the caller owns
 * it; `"take"` — it is claimable per message and the caller may take it (the
 * poll's commit makes the caller its owner, R3.3); `"claim"` — it follows an
 * open, unowned document the caller may claim now (the commit claims the
 * document, R4.3); `"neither"` — it is not handed. While ownership is off
 * every message reads `"owns"`, which filters nothing.
 */
export type InboxChatScope = "owns" | "take" | "claim" | "neither";

/**
 * Where a poll stands on one open document, as the poll's scope snapshot
 * holds it: an {@link InboxScope}, `"unread"` when the scope read for it
 * threw (the poll neither reads nor acknowledges it and keeps the reader's
 * position there, so nothing it was owed is passed), or `"closed"` for an id
 * the poll did not find open (master's behaviour applies).
 */
export type InboxDocumentScope = InboxScope | "unread" | "closed";

/** What a poll needs from ownership, fixed when the poll begins. */
export interface InboxPollScope {
  /**
   * False while ownership is off: the poll reads every document,
   * acknowledges as master does and returns no `ownership` field. True flag
   * on, for every caller — one with no record included, whose every document
   * is `"neither"`.
   */
  readonly scoped: boolean;
  /** The document's answer in this poll's snapshot. */
  scopeOf(documentId: string): InboxDocumentScope;
  /**
   * Apply a poll's claim of `documentId` (the inbox commit, ownership design
   * §6.2), only if, now: the snapshot answered `"may-claim"` for it; it is
   * still open (`stillOpen`, read by the caller from the document registry);
   * it is still unowned (an entry whose record is gone reads as unowned, and
   * the claim then runs a handover inside `setDocOwner`); the caller's record
   * still exists, unless the caller is Tandem's Claude (`tandem`), which
   * needs none (the ownership change creates it); and the scope rule, with the poll's own clock reading, still
   * answers `"may-claim"`. `sinceSeq` is the registry counter before this
   * poll's pass over the document. Never throws. Answers `"held"` when the
   * caller holds the document afterwards; `"refused"` when a check refused it
   * and nothing changed; `"changed"` when `setDocOwner` was called but the
   * caller does not hold the document after it (a re-entrant lapse moved it
   * on): its handover may already have re-owed the document's items, which
   * the caller must not undo. `setDocOwner` is total, so one that failed
   * before writing the entry also reads `"changed"`; the inbox then keeps
   * this poll's cursor-less ledger keys (a missed undo, never a loss of an
   * entry). Judged unreachable: with `sinceSeq` given, nothing before the
   * entry write can throw.
   */
  claim(documentId: string, sinceSeq: number, stillOpen: boolean): InboxClaimOutcome;
  /** The documents the caller holds right now (empty for no record). */
  holding(): string[];
  /**
   * The chat owners PR (R4.1): what this poll may do with the user chat
   * message under `key`, which names `documentId` (undefined when it names
   * none). An open document's answer is the snapshot's; per-message owners
   * and Tandem's Claude's presence are read live. A caller with no record is
   * handed nothing (R4.6). Local-period chat is skipped by the collectors
   * before they ask.
   */
  chatScopeOf(key: string, documentId: string | undefined): InboxChatScope;
  /**
   * The chat half of a poll's commit (R3.3, R4.4), after the response
   * validated and its claims were applied: `taken` (messages of scope
   * `"take"` it handed) each get the caller as per-message owner, origin
   * "poll", if they still have none; every key in `handed` is remembered as
   * handed to the caller (Ruling 4's arm). Nothing for a caller with no
   * record. Never throws.
   */
  commitChat(taken: readonly string[], handed: readonly string[], out: InboxChatCommit): void;
  /**
   * Undo `commitChat` for a poll that threw after its chat commit: each
   * owner it recorded in `out.owners` goes if this caller still holds it
   * with origin "poll", and each key it added to the caller's "handed"
   * memory (`out.handed`, only those an earlier poll had not already
   * handed) leaves it again (the response never returned). Never throws.
   */
  dropChatOwners(out: InboxChatCommit): void;
  /**
   * Step 2 of `settles` (the posts PR, R3.4, R3.8), called by a cursor poll
   * the moment its acknowledgement confirmed a chat hand-out: `settle` is
   * given this caller's own final reply rows and the scope test ("owned by
   * the caller now"), writes what it adds, and returns the added keys, each
   * of which takes the caller as its answerer if it has none. Nothing for a
   * caller with no record. Never throws.
   */
  settleHandOut(
    settle: (rows: readonly string[], owns: (key: string) => boolean) => readonly string[],
  ): void;
  /**
   * The second step of #2360's `answers` (the plan's §3), called by a cursor
   * poll right after it applied its acknowledgement: `settle` is given this
   * caller's own accepted final thread replies (copies, each with the
   * caller's hold mark on its document now: {@link ThreadReplyWriteAtPoll}),
   * appends to each what the poll confirmed, and returns the reply ids no later poll can add to,
   * which are forgotten. Nothing for a caller with no record, and while
   * ownership is off. Never throws.
   */
  settleThreadReplies(
    settle: (writes: readonly ThreadReplyWriteAtPoll[]) => readonly string[],
  ): void;
  /**
   * The notice rule (ownership design §6.3 step 2, as the notice-rule PR's
   * brief rules): the document's handover mark, read live, or 0 when no
   * handover has run on it this server run. A notice whose registry entry is
   * at or below it was handed to a holder the document has since left, and is
   * handed to nobody again (`inbox/ledgers.ts`, `settleNotices`). **The one
   * reader of `handoverSeq`.** 0 while ownership is off.
   */
  settledThrough(documentId: string): number;
  /**
   * The caller's change notices not yet drained, oldest first, as copies
   * (the change-notice PR). Changes nothing. Empty for a caller with no
   * record, and while ownership is off.
   */
  changes(): readonly ChangeNotice[];
  /**
   * **The drain point**: remove the caller's whole queue and return it, in
   * one swap (a throw cannot half-drain it). A poll calls it once, after its
   * claims, and reads `holding` right after, with no ownership change
   * between (Requirement 3.2). Empty for a caller with no record.
   */
  drainChanges(): InboxChangeBatch;
  /**
   * Put a drained batch back, for a poll that threw after its drain point
   * (Requirement 4.2): before every notice queued since, in its order, then
   * the cap (oldest dropped). Nothing if the record the batch came from is
   * gone or was created again (a new record never inherits). Never throws.
   */
  giveBack(batch: InboxChangeBatch): void;
  /**
   * Of `documentIds`, those Tandem's Claude took back from the caller, read
   * live: a standing `taken back` loss (#2358 PR 3b-2b4b), for the exclusion
   * texts. Empty for a caller with no record id, and while ownership is off.
   */
  takenBack(documentIds: readonly string[]): string[];
  /**
   * Of `documentIds`, those the user released from the caller, read live: a
   * standing `released` loss (#2358 PR 5a), for the exclusion texts. Empty
   * for a caller with no record id, and while ownership is off.
   */
  released(documentIds: readonly string[]): string[];
}

/** What a poll's `commitChat` changed, filled as it goes so a throw part-way still reports it. */
export interface InboxChatCommit {
  /** Keys whose per-message owner this poll set. */
  readonly owners: string[];
  /** Keys this poll added to the caller's "handed" memory. */
  readonly handed: string[];
}

/** What a poll drained (`InboxPollScope.drainChanges`). */
export interface InboxChangeBatch {
  readonly notices: readonly ChangeNotice[];
}

/** What applying a poll's claim came to (`InboxPollScope.claim`). */
export type InboxClaimOutcome = "held" | "refused" | "changed";

/** One of the poll claim's commit-time checks, for {@link setInboxClaimCheckForTests}. */
export type InboxClaimCheck = "claimable" | "open" | "unowned" | "record" | "scope";

/**
 * What `tandem_reply`'s ownership gate decided (the chat owners PR, R5;
 * the posts PR, R1; ownership design §7.3). `legacy`: run master's path
 * unchanged (ownership off only). `refused`: the error to return, with
 * nothing written; `stage` says whether the arguments decided it (answered
 * before the licence) or ownership did (answered after it). `accepted`:
 * stamp the row with `documentId` (a reply's message's document or none; a
 * post's, R1.2 and R1.3), then call `apply` with the appended row's key once
 * the append has landed, in the same synchronous run.
 */
export type ReplyGate =
  | { readonly kind: "legacy" }
  | {
      readonly kind: "refused";
      readonly stage: "arguments" | "ownership";
      readonly code: "INVALID_ARGUMENT" | "NOT_DOC_OWNER" | "INTERNAL_ERROR";
      readonly message: string;
      readonly details?: Record<string, unknown>;
    }
  | {
      readonly kind: "accepted";
      readonly documentId: string | undefined;
      apply(rowKey: string): void;
    };

/**
 * What the gate needs to know about documents for a post (the posts PR,
 * R1.2, R1.3), read from the document registry by the caller, since this
 * module never imports it. Called only with ownership on.
 */
export interface ReplyGateDocuments {
  /** Whether `documentId` is open now. */
  isOpen(documentId: string): boolean;
  /** The active document's id, or undefined. */
  activeDocumentId(): string | undefined;
}

/**
 * A document's holder as the read tools label it (#2358 PR 5c; ownership
 * design §5.7): the published `owner` (label, display kind, kind) plus `you`,
 * which says whether the holder is the calling record.
 */
export interface ToolOwnerLabel extends HolderView {
  readonly kind: OwnershipKind;
  readonly you: boolean;
}

/** The two controls on a document (ownership design §10.1). */
export type OwnershipControlAction = "release" | "assign";

/**
 * What a Release or Assign did, for the route's answer (ownership design
 * §10.1; stories OWN-CTL-05, -07, -10): `changed` and `unchanged` are 200s
 * (`{changed}`), `unknown-owner` a 404, `owner-detached` and `busy` 409s,
 * `not-open` a 404, `cancelled` the caller went away before the turn (nothing
 * changed and nobody is answered).
 */
export type OwnershipControlOutcome =
  | "changed"
  | "unchanged"
  | "unknown-owner"
  | "owner-detached"
  | "not-open"
  | "busy"
  | "cancelled";

/**
 * One entry of the owners list (`GET /api/ownership/owners`; ownership design
 * §10.1): a record by its label and display kind, never its owner id, with
 * the ids of the documents it holds (the route turns them into basenames) and
 * whether it can be given a document now.
 */
export interface OwnerListing {
  readonly label: string;
  readonly displayKind: DisplayKind;
  readonly holds: readonly string[];
  readonly canTake: boolean;
}

/**
 * What a Release or Assign of a chat message did, for the route's answer
 * (#2358 PR 5a-2; ownership design §10.1, §10.2): `changed` and `unchanged`
 * are 200s; `unknown-message` (no user chat message has that id) and
 * `unknown-owner` are 404s; `owner-detached`, `follows-document` (the message
 * follows an open document, whose own Release and Assign move it), `answered`
 * (a final reply already answered it) and `not-controllable` (local-period
 * chat, which a local model answers) are 409s. A message carried over from
 * before a restart may be Assigned ({@link controlCarriedOver}).
 */
export type MessageControlOutcome =
  | "changed"
  | "unchanged"
  | "unknown-message"
  | "unknown-owner"
  | "owner-detached"
  | "follows-document"
  | "answered"
  | "not-controllable";

/**
 * The launcher's facts the published state reads (the supervisor's
 * `tandemPresence().launcherFacts()`, wired in `index.ts`). Each is a fact
 * about Tandem's Claude, never about a record.
 */
export interface LauncherFacts {
  /** A child process is alive. */
  readonly running: boolean;
  /** A start is pending: a queued start pass, a spawn under way or a scheduled restart. */
  readonly startPending: boolean;
  /** The live standby is Off. */
  readonly off: boolean;
  /** The last plan found no launchable Claude Code integration. */
  readonly notSetUp: boolean;
  /** An error with no restart underway, or a tripped breaker (ownership design §8.1). */
  readonly stayingDown: boolean;
  /** The latest run failed to bind (ownership design §8.7). */
  readonly bindFailed: boolean;
  /** Start can help (ownership design §10.2, "Where Start can help"). */
  readonly startable: boolean;
}

/** One look at chat: what is published from it, built once per synchronous run. */
export interface ChatPublishState {
  /** Every unanswered, non-local-period user message's facts, by chat key. */
  readonly owners: PublishedChatOwners;
  /**
   * For each open document, the clock of the oldest user message that
   * follows it and is owed to a fresh reader (ownership design §8.5).
   */
  readonly waitingByDocument: ReadonlyMap<string, number>;
  /** The summary's "chat waiting" ({@link OwnershipSummary.chatWaiting}). */
  readonly chatWaiting: boolean;
  /** The summary's "chat stale" ({@link OwnershipSummary.chatStale}). */
  readonly chatStale: boolean;
}
