/**
 * Multi-session document ownership: owner records and ownership entries (#2358, ADR-054; ownership
 * design v5 §2–§4, docs/spikes/multi-session-ownership/README.md).
 *
 * **Flag-gated** (on since the flip). Every exported function that production code calls returns at
 * once while `ownershipEnabled()` is false, so a build with ownership off never creates a record,
 * an entry or a timer. (The wiring seams — `setTransportView`, `setOwnershipSeqSource` and their
 * kin — only store a function, which nothing calls while ownership is off.)
 *
 * **What is here.** PR 1a: records, labels, display kinds, attachment and lapse (ownership design
 * §3.4), the ownership map, `setDocOwner`, the default rule's user-side seam, a presence seam that
 * answers "not present" until PR 3b, and `startOrWake`, step 5's seam (a no-op until 3b-2b1c made
 * it the forward to the supervisor, through a sink `index.ts` sets). PR 1c: the decisions
 * enforcement rests on (`checkWrite`, `decideTake`, `takeDocument`), loss records (ownership design
 * §5.3) and the thread answerers (ownership design §5.5). PR 2a: a write's claim takes effect at
 * its operation's outcome (`beginWriteClaim`, `settleWriteClaim`), and the inbox scope read the
 * scope PR will call (`inboxScopeOf`). The handover PR: the handover (`handOver`, ownership design
 * §6.3's rule) for user comments and thread replies, and the writing of `handoverSeq`. The scope
 * PR: the inbox's one door (`inboxOwnership`: a poll's scope, its claims and `holding`) and the
 * stuck-write release in `inboxScopeOf`. The notice-rule PR: the one reader of `handoverSeq`
 * (`settledThrough` on a poll's scope). The change-notice PR: change notices (step 3 of the
 * composite, and the tab close's notice), queued per record and drained by a poll through
 * `inboxOwnership` (`ownership.changed`). The chat owners PR: per-message owners of user chat
 * messages (ownership design §7.1, §7.2), the inbox's chat scope, acknowledgement and claims
 * through the same door, the reply gate for a `tandem_reply` that names a message
 * (`inboxOwnership.replyGate`, design §7.3 rule 1), and the chat half of a handover and of the tab
 * close (design §6.5, §7.2). The posts PR: posts through the same gate (design §7.3 rule 2),
 * answered-once for chat (the chat answerers), the handled rule without the global received-sweep
 * (`settles`, written by the chat side, and who wrote each reply row), the boot's carried-over
 * messages, and the switch that has a client connection's changes to the chat map undone
 * (`undoClientChatWrites`). The delivery-rounds PR: whether delivery rounds are keyed by document
 * and by message (`keyedDeliveryRounds`, read through a seam by `events/delivery-state.ts`; flag on
 * keyed, flag off master's one global round). PR 3b-2c: the greeting by bound transport ({@link
 * greetingTransportBound}). PR 5a: the user's Release and Assign of a document ({@link
 * controlDocumentOwner}). PR 5a-2: of a chat message ({@link controlMessageOwner}), with the
 * message's loss record, and a document's control moving the messages its close gave an owner. PR
 * 5a-3: the published state's readers ({@link publishedOwnerFields}, {@link ownershipSummary}) and
 * step 4's publish sink; the registry and `ownership-publish.ts` write what they answer. **Nothing
 * here answers a tool call**: the MCP tool wrapper (`mcp/owned-op.ts`) asks these functions and
 * builds the refusal, so `/api`, autosave and the reload family never meet a check (ownership
 * design §3.1).
 *
 * **Nearly a leaf.** The directory imports the flag, one helper from `sessions/context.ts`, the operation
 * queue, two names from `mcp/transport-registry.ts`, the spawn-end listener seam of
 * `sessions/owner-handle-bind.ts` (#2358 PR 3b-2b3b; that module is a leaf), the refusal copy
 * (`ownership-refusal.ts`, which imports only types from here), `crossBasename` from `src/shared`
 * (dependency-free), the client-name and agent-name constants of `sessions/connected-client.ts` and
 * `sessions/tandem-agent-name.ts`, the published types of `shared/ownership-published.ts` and
 * `node:crypto` (the layers test lists every file) — never the document registry or anything under `documents/`,
 * so every route and service that calls it keeps its module graph. Callers pass document ids in,
 * and the chat side is reached only through the `setOwnershipChatSide` seam wired at boot: this
 * module never reads the chat map or writes a CTRL row.
 *
 * **Identity headers select, they do not prove** (ownership design §11.1). Ownership coordinates
 * Claude sessions; it is not a security boundary.
 *
 * **Thirteen files, in layers.** This was one file (`sessions/ownership.ts`) until tech-debt step
 * D2. The files are layers of its reference graph: a file imports only files above it in this
 * list, never one below, and `tests/server/ownership-module-layers.test.ts` holds that. A
 * module-level variable is assigned only in the file that declares it.
 *
 * 1. `types.ts`: The shapes ownership works in: owner records, entries, views, and the constants
 *    they use.
 * 2. `decision-types.ts`: The shapes of ownership's answers: write decisions, take decisions, poll
 *    scope, the user's controls and the published state.
 * 3. `seams.ts`: The seams `index.ts` wires at boot (sources, sinks, the chat side), the test
 *    hooks, the chat look's memo and the rate-limited log. Each variable here is assigned only in this file; the other
 *    files read it.
 * 4. `state.ts`: The maps ownership keeps (records, entries, loss records, answerers, message
 *    owners), the transport mode, making a record with its label, the attachment reads and the
 *    handover (`handOver`).
 * 5. `standing.ts`: Reading where a session stands: a document's entry, the caller's standing on a
 *    document or a chat message, change notices, and a write's claim being opened.
 * 6. `records.ts`: Records and what hangs on them: resolving a transport's record, polls and
 *    presence stamps, clearing grace and retry timers, answerers, carried-over chat, labels and the owners
 *    list, and the waiting reads for Tandem's Claude.
 * 7. `start-or-wake.ts`: Step 5 of a change: start or wake Tandem's Claude, the ownership frame,
 *    delivery rounds owed, and the waiting reads those decisions rest on.
 * 8. `changes.ts`: Changing who owns what: `setDocOwner`, a record's lapse and deletion, the
 *    user-open default, presence and mode notes.
 * 9. `published.ts`: The published state (owner fields per open document, the composer summary,
 *    the chat look, whose memo is in `seams.ts`) and a chat message's control being applied.
 * 10. `lifecycle.ts`: Transports and spawns coming and going: registration, re-pointing, rejudging
 *    attachment, grace, the detached cap, and a document's close.
 * 11. `decisions.ts`: The decisions the MCP tool wrapper asks (`checkWrite`, `decideTake`,
 *    `takeDocument`, a write claim's outcome) and the user's Release and Assign.
 * 12. `gates.ts`: The inbox's one door (`inboxOwnership`): a poll's scope and claims, and the
 *    reply and post gates.
 * 13. `test-seams.ts`: Tests only: the snapshot, two direct setters, and the reset of everything.
 */
import type { PublishedDisplayKind } from "../../shared/ownership-published.js";
import type { LossCause, OwnershipRefusalReason } from "../sessions/ownership-refusal.js";

/**
 * How a record was identified (ownership design §2, §3.1). Server-derived.
 * `unbound-child` (one per spawn, owner id `spawn:<n>`) and `child-private`
 * (one per transport, owner id `private:<Mcp-Session-Id>`) are rule 0's
 * records for Tandem's own children that did not bind (#2358 PR 3b-2b3a);
 * only {@link resolveTransportRecord} and the re-pointing at a spawn's start
 * or teardown (3b-2b3b) make them, and only while the own-spawn seam is set
 * ({@link setOwnSpawnSource}).
 */
export type RecordKind =
  | "tandem"
  | "claude"
  | "bridge"
  | "http"
  | "local"
  | "unbound-child"
  | "child-private";

/** What the badge may call a record (ownership design §10.3): a closed list. */
export type DisplayKind = PublishedDisplayKind;

/**
 * The cause words of `tandem_checkInbox`'s `ownership.changed` (the change-notice PR, Requirement
 * 7): a closed set, each a past-tense fact in plain English that reads by itself. Their
 * descriptions live in `ownership-refusal.ts` (`CHANGE_CAUSE_FACTS`), a `Record` over this type,
 * and the output schema's enum is this list, so no word can be queued that the schema does not
 * list. A cause no production path makes today (Tandem's Claude's gains and losses) is not here:
 * each joins with the PR that produces it. Release and Assign joined with #2358 PR 5a (the
 * ownership route): a released session is told only that the document was released, never that the
 * user chose it (ownership design §11.3). A chat post's claim joined with the posts PR (R1.8); a
 * terminal's loss to Tandem's Claude (a take-back, or its own `tandem_open`: the `taken back` loss)
 * with #2358 PR 3b-2b4c. None equals an internal {@link OwnershipChangeCause}.
 */
export const CHANGE_CAUSES = [
  "your write claimed it",
  "a poll of yours claimed it",
  "a chat reply of yours claimed it",
  "a chat post of yours claimed it",
  "you opened or created it",
  "another session took it",
  "its tab was closed",
  "Tandem stopped counting this session as attached",
  "Tandem's Claude took it back",
  "it was released",
  "it was assigned to another session",
  "it was assigned to this session",
] as const;
export type ChangeCause = (typeof CHANGE_CAUSES)[number];

/** One queued change notice: `ownership.changed`'s three keys, and a closed document's name. */
export interface ChangeNotice {
  readonly documentId: string;
  readonly change: "gained" | "lost";
  readonly cause: ChangeCause;
  /**
   * A tab close's notice only: the document's file name at the close
   * (Requirement 8.3), for the summary. **Never part of a `changed` entry.**
   * Freed with the notice.
   */
  readonly closedName?: string;
}

/**
 * At most this many change notices per record; past it the oldest go.
 * `changed`'s description names the number (`output-schemas.ts` reads it).
 */
export const MAX_CHANGE_NOTICES = 100;

/** What can move a document (ownership design §4.1). */
export type OwnershipKind = "default" | "claimed" | "opened" | "assigned";

/**
 * Why an ownership entry changed. Later PRs add their causes. `claim` is a write to an unowned
 * document, applied once the write's outcome is known (a refusal that never claims, §5.1, and a
 * throw apply nothing, so there is no cause for undoing one); `take` a `tandem_open` (ownership
 * design §4.2); `stale` an entry whose record was gone; `poll-claim` an inbox poll that was handed
 * items on an unowned document it may claim (the scope PR, applied in the poll's synchronous
 * commit, not at a turn in the queue); `reply-claim` an accepted `tandem_reply` to a chat message
 * on an unowned document the caller may claim (the chat owners PR, applied in the reply's one
 * synchronous run, not at a turn in the queue: Bryan's decision of 2026-11-11, "Chat replies always
 * get through"); `post-claim` an accepted chat post (a `tandem_reply` with no `replyTo`) that names
 * an open, unowned document the caller may claim (the posts PR, R1.2; applied in the post's one
 * synchronous run, an unqueued change like `reply-claim`); `presence` Tandem's Claude becoming
 * present (an open document with no entry goes to `default`) or ceasing to be (each document it
 * holds goes unowned), each at the document's turn in its queue (#2358 PR 3b-2b4a, {@link
 * noteTandemPresence}; ownership design §4.2). `release` and `assign` are the user's controls
 * (#2358 PR 5a, `POST /api/ownership`; ownership design §10.1), each at the document's turn in its
 * queue ({@link controlDocumentOwner}).
 */
export type OwnershipChangeCause =
  | "user-open"
  | "presence"
  | "lapse"
  | "take-back"
  | "claim"
  | "take"
  | "stale"
  | "poll-claim"
  | "reply-claim"
  | "post-claim"
  | "release"
  | "assign";

/** What a refusal may say about a record: its label and display kind, never its id. */
export interface HolderView {
  readonly label: string;
  readonly displayKind: DisplayKind;
}

/** A refused ownership decision. `holder` is null when no record holds the document, or its record is gone. */
export interface OwnershipRefusal {
  readonly ok: false;
  readonly reason: OwnershipRefusalReason;
  readonly cause?: LossCause;
  readonly holder: HolderView | null;
}

/** The one record per server run that is Tandem's own Claude (ownership design §3.2). */
export const TANDEM_OWNER_ID = "tandem";
/** The one record a stdio-mode server answers every call as (ownership design §3.1 rule 4). */
export const LOCAL_OWNER_ID = "local";

/**
 * Claude Code's `clientInfo.name`. **Unverified**, like
 * `CLAUDE_DESKTOP_CLIENT_NAME`: nothing displays a display kind until PR 5,
 * whose hand tests read it from a real "MCP session established" line.
 */
export const CLAUDE_CODE_CLIENT_NAME = "claude-code";

/** The grace a detached record gets before it lapses (ownership design §3.4). */
export const DEFAULT_GRACE_MS = 2 * 60 * 1000;

/**
 * At most this many records may be detached (in their grace) at once. Each
 * `initialize` with a new identity header creates a record, and any local
 * process can send those, so without a bound the records and their timers
 * would grow at the `initialize` rate for two minutes. Past it, the excess
 * lapses at once: records holding nothing first, then the one detached
 * longest. Live records are already bounded by the transport registry's
 * session cap.
 */
export const MAX_DETACHED_RECORDS = 64;

export interface OwnerRecord {
  /**
   * The record's key: `claude:<id>`, `bridge:<client id>`, `http:<Mcp-Session-Id>`,
   * `local` or `tandem`. The first three carry a raw header value, and an
   * `Mcp-Session-Id` is a bearer value for its transport, so **an `ownerId` is
   * never published**: not in the ctrl room (`broadcastOpenDocs`), not in a tool
   * result, an `/api` response or diagnostics. Anything a person or another
   * session sees names the record by its `label`. Log lines pass it through
   * `sessionIdForLog`. `tests/server/ownership-source-pins.test.ts` pins which
   * `src` files may mention it.
   */
  readonly ownerId: string;
  readonly recordKind: RecordKind;
  /** `owner-` plus random characters. Never derived from a session id. */
  readonly label: string;
  /** The latest `initialize`'s self-reported `clientInfo.name`. */
  clientName?: string;
  /** When this record last polled its inbox (the plan's "per-record last-poll time"). */
  lastPollAt?: number;
  graceTimer?: ReturnType<typeof setTimeout>;
  /** When `graceTimer` was last armed, so the cap lapses in expiry order. */
  graceArmedAt?: number;
  /** Set once the grace expired; cleared when the record is attached again. */
  lapsed?: boolean;
  /**
   * The record's change notices not yet drained, oldest first (the
   * change-notice PR). Shared by everything that polls as this record.
   * **Not counted by `recordHoldsState`** (Ruling 6): a lapse queues one for
   * the lapsing record, and counting it would keep a dead record alive. Goes
   * with the record, so a record created again under the same owner id
   * starts with none. At most {@link MAX_CHANGE_NOTICES}.
   */
  changeNotices?: ChangeNotice[];
  /**
   * Made by re-pointing Tandem's own child's bound transports at its teardown
   * (`noteOwnSpawnEnded`): its lapse is the child's own leftovers going, so it
   * starts nothing (Bryan, 2026-11-23: "No, its own lapse starts nothing").
   */
  fromOwnTeardown?: boolean;
}

/** One document's ownership entry (ownership design §2). No entry means unowned. */
export interface OwnershipEntry {
  readonly ownerId: string;
  readonly kind: OwnershipKind;
  readonly since: number;
  /** The inbox registry's counter when the entry was made (`setOwnershipSeqSource`). */
  readonly sinceSeq: number;
  /**
   * The hold mark (#2360 PR B): the registry's counter when this record's
   * CURRENT hold of the document began. Unlike `sinceSeq` it survives a
   * rewrite that leaves the holder the same record (a change of kind: a
   * `tandem_open` or a Release falling back to `default`; an Assign to the
   * current holder is a no-op that never reaches `setDocOwner`), since
   * nothing was handed to anyone else meanwhile; a change
   * of holder (which runs a handover) starts it again at `sinceSeq`. Read only by a thread reply's `answers` (`owned-op.ts`'
   * `callerHoldMark` and the poll's second step): an entry registered at or
   * below it may have been handed to another reader.
   */
  readonly holdSinceSeq: number;
}

/**
 * The slice of a transport-registry entry attachment is judged from. The
 * view is the registry's own entries, so re-pointing a transport
 * (`repointTransports`, #2358 PR 3b-2b3b, reached only while rule 0 routes)
 * writes `ownerId` on them; nothing else here writes through the view.
 */
export interface TransportViewEntry {
  /** The transport's `Mcp-Session-Id`: a private record's key. */
  readonly sessionId?: string;
  readonly clientName?: string;
  ownerId?: string;
  openStreams: number;
  streamEver?: boolean;
}

/**
 * How a message's per-message owner was set (the chat owners PR, R3.3).
 * `assign` is the user's Assign of the message (#2358 PR 5a-2; ownership
 * design §10.1, §10.2): the one origin written by an overwrite, never by the
 * check-and-set ({@link applyMessageControl}).
 */
export type MessageOwnerOrigin = "poll" | "reply" | "acknowledgement" | "close" | "assign";

/** A user chat message's per-message owner (ownership design §7.1, §7.2). */
export interface MessageOwner {
  readonly ownerId: string;
  /**
   * How it was set. Never rewritten: an owner keeps the origin it was set
   * with (R3.3), except by the user's Assign of the message, which replaces
   * the whole owner (#2358 PR 5a-2, the one exception to R3.3).
   */
  readonly origin: MessageOwnerOrigin;
  /**
   * Origin `close` only: the document whose tab close set it. The document's
   * Release and Assign read it, to move the message with its document
   * (R3.4; #2358 PR 5a-2, {@link moveCloseDerivedChat}).
   */
  readonly closedDocumentId?: string;
}

/**
 * One accepted final thread reply (#2360, the second step of
 * `docs/plans/2360-thread-replies.md` §3): its row, where it is, and the
 * delivery registry's counter when it was accepted (`seqSource`). A later
 * acknowledging poll by the same record appends to its `answers` the thread
 * entries that poll confirms and the registry had handed out at or below
 * `seqAtAccept` (`inbox/chat-settle.ts`, `settleThreadReplyRows`).
 */
export interface ThreadReplyWrite {
  readonly replyId: string;
  readonly documentId: string;
  readonly annotationId: string;
  readonly seqAtAccept: number;
}

/**
 * A remembered final thread reply as a poll's second step is handed it
 * (#2360 PR B): with the caller's hold mark on its document now
 * (`OwnershipEntry.holdSinceSeq`), or undefined when the caller does not hold it.
 * The step lists only entries registered above the mark, as the first step
 * does (`owned-op.ts`' `callerHoldMark`): an entry another reader
 * acknowledged before the hold began (a claim of an unowned document is no
 * handover, so it retires nothing) was never handed to this record, though a
 * cursor's mark reads it as seen.
 */
export interface ThreadReplyWriteAtPoll extends ThreadReplyWrite {
  readonly holdSinceSeq: number | undefined;
}

/** What the ownership side needs to know about one user chat row. */
export interface ChatMessageFacts {
  /** The document the row names, if any. */
  readonly documentId?: string;
  /** Whether that document is open now. False for a row that names none. */
  readonly documentOpen: boolean;
  /** #1123 A2's local-period chat: no owner, never claimable (Ruling 9). */
  readonly localPeriod: boolean;
  /**
   * The row's own timestamp (its arrival), when it carries one (#2358 PR 5d:
   * the pickup and stall clock of a message that never changed owner).
   */
  readonly timestamp?: number;
  /**
   * The row was written in this server run (the waiting rule's restart row,
   * Bryan's "Written since boot"; #2358 PR 5d). Absent reads as false: a row
   * not known to be this run's never raises a published flag.
   */
  readonly writtenThisRun?: boolean;
}

/**
 * The chat side, as the ownership side may use it (the chat owners PR, R2.2).
 * **This module never reads the chat map or writes a CTRL row**: everything it
 * needs from chat comes through these eight members (`owedToFreshReader` is
 * #2358 PR 3b-2b1b-chat's, `unhandledKeys` 3b-2b4b's), which `src/server/index.ts`
 * wires once at boot (`setOwnershipChatSide`, pinned from source in
 * `tests/server/ownership-source-pins.test.ts`). Each is synchronous.
 */
export interface OwnershipChatSide {
  /**
   * The keys of the user chat messages that are **handled** now (the posts
   * PR, R3.2; design §5.5, §6.4): a real Claude final reply written by the
   * server names it in `replyTo` or lists it in `settles`. Rows with
   * `inProgress`, `superseded`, `agentIdentity` or `chatNotice` count for
   * nothing, and there is no received-sweep. One call reads every chat row
   * once.
   */
  handledKeys(): ReadonlySet<string>;
  /** The keys of the user messages on `documentId` that are not handled and not local-period chat. */
  messagesOn(documentId: string): readonly string[];
  /** The keys of every user message that is not handled and not local-period chat (#2358 PR 3b-2b4b). */
  unhandledKeys(): readonly string[];
  /** The facts of the user row under `key`, or undefined when there is none (no row, or not a user row). */
  message(key: string): ChatMessageFacts | undefined;
  /**
   * The chat half of a handover (ownership design §6.5 steps 1 and 2): each of
   * `keys` that is a user row, not local-period chat and not handled has its
   * chat entry retired and is written `read: false` with no `delivered`, in
   * one server-origin transaction, and every live acknowledgement of it is
   * marked `superseded` in the same write (the posts PR, R3.3). It pushes
   * nothing and wakes nothing.
   */
  reOwe(keys: readonly string[]): void;
  /**
   * Step 1 of `settles` (the posts PR, R3.4), first half: the earlier
   * messages of the reply row's batch already marked received. Writes
   * nothing.
   */
  settleCandidates(rowKey: string): string[];
  /** Step 1, second half: add `keys` to the row's `settles`. Returns the keys added. */
  addSettles(rowKey: string, keys: readonly string[]): string[];
  /**
   * The keys of the user chat rows a fresh cursor reader would be handed if
   * it may have them (user rows, not handled, not local-period chat, not
   * read, admitted by the chat schema). Writes nothing, logs nothing.
   */
  owedToFreshReader(): readonly string[];
}

/** The current spawn of Tandem's own Claude, as the supervisor numbers it. */
export interface OwnSpawn {
  readonly n: number;
  readonly sessionId: string;
}

/** What reaches step 5: a document's change, or a change of a message's owner (R6.4). */
export type WakeCause = OwnershipChangeCause | "message-owner" | "departure";

/**
 * The steps of the ownership-change composite (ownership design §4.3), as a
 * test may watch them. `"handover"` is reported where the design puts step 1,
 * when the change is found to leave a record and BEFORE the entry is
 * written; the handover's work (`handOver`) runs after the entry, so this
 * step says a handover was decided, not that it has run.
 */
export type CompositeStep = "handover" | "loss" | "entry" | "notices" | "publish" | "wake";
