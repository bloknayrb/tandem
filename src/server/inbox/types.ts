/**
 * The inbox's shared shapes: what a poll hands each collector, the items it returns, and the two ledger interfaces.
 */
import { cutQuote } from "../../shared/snapshot.js";
import type { Annotation } from "../../shared/types.js";
import type { getDocumentStore } from "../mcp/document-store.js";
import type { ReaderCursor, ScopeView } from "../mcp/inbox-cursor.js";
import type { ModeState } from "../mode.js";
import type { inboxOwnership } from "../ownership/gates.js";

/** `activity.selectedText`'s cap. Below a chat quote's, because every poll repeats it. */
export const ACTIVITY_SELECTION_CAP = 4_000;

export type DocumentStore = NonNullable<ReturnType<typeof getDocumentStore>>;

/** The `activity` object `tandem_checkInbox` returns. */
export interface InboxActivity {
  /** The document `activity` describes: the named one, or the active one on a default poll. */
  documentId: string | null;
  isTyping: boolean;
  cursor: number | null;
  lastEdit: number | null;
  selectedText: string | null;
  /** Where all of `selectedText` is, which may be cut. Null exactly when it is. */
  selectionRange: { from: number; to: number } | null;
  selectionAt: number | null;
}

export interface DocumentInbox {
  userActions: InboxUserAction[];
  userResponses: InboxUserResponse[];
  userReplies: InboxUserReply[];
  activity: InboxActivity;
}

/** `activity` when no document supplied one. */
export function emptyActivity(): InboxActivity {
  return {
    documentId: null,
    isTyping: false,
    cursor: null,
    lastEdit: null,
    selectedText: null,
    selectionRange: null,
    selectionAt: null,
  };
}

/**
 * The ledger surface the annotation collector reads and writes, and nothing
 * else (PR #2225 review). The collectors take THIS rather than `Map`, because
 * the staged overlay below buffers exactly `get`/`set`/`has`: a `Map` parameter
 * would let a collector reach `size`, iteration or `delete`, which on an overlay
 * answer for one pass's writes while looking like the whole ledger. A real
 * `Map<string, number>` satisfies it, so tests still pass one.
 */
export interface InboxLedger {
  get(key: string): number | undefined;
  set(key: string, value: number): unknown;
  has(key: string): boolean;
}

/** {@link InboxLedger} for the reply ledger. A real `Set<string>` satisfies it. */
export interface ReplyLedger {
  has(key: string): boolean;
  add(key: string): unknown;
}

/** A poll's ownership scope (`inboxOwnership.begin`). */
export type PollScope = ReturnType<typeof inboxOwnership.begin>;

/** A reader's position in one document: its listed view, or the shared mark. */
export function viewOf(reader: ReaderCursor, documentId: string): ScopeView {
  return reader.docs.get(documentId) ?? { mark: reader.m, held: new Set() };
}

/**
 * Safely slice text and truncate to `cap` chars.
 *
 * **Not test-only.** Three production callers, all on the inbox poll path: the
 * `selectedText` in `collectDocumentInbox` (`collect-document.ts`), and both
 * annotation collectors (`annotations.ts`).
 */
export function safeSlice(text: string, from: number, to: number, cap = 100): string {
  const start = Math.max(0, Math.min(from, text.length));
  const end = Math.max(start, Math.min(to, text.length));
  return cutQuote(text.slice(start, end), cap);
}

/**
 * The per-poll values BOTH inbox collectors need, passed as one object (#1702).
 *
 * Every field is required: an optional field would be the Unit 8j-2 default
 * under a new name. A new value both buckets need goes HERE, never as a
 * positional parameter on one collector. `tests/server/awareness-tools.test.ts`
 * holds three `expectTypeOf` pins that turn `typecheck:tests` red: the exact
 * shape of this interface (so a new OPTIONAL field fails, as does any field
 * added without updating the pin), and the parameter tuples of both exported
 * collectors plus the private `processUnsurfacedInboxAnnotations` (so a
 * defaulted positional parameter on any of them fails). Values that belong to
 * one collector (`surfaced`, `refreshAll`, `loadReplies`, `replySurfaced`) stay
 * positional.
 */
export interface InboxPollContext {
  /**
   * The mode resolved for THIS poll — the Solo privacy gate (`hideFromAI`).
   * `"indeterminate"` is NOT fail-closed: it holds only records already stamped
   * `heldInSolo`, so a fallback here surfaces unmarked user records in Solo.
   */
  modeState: ModeState;
  /**
   * Scopes both ledger keys. A bare-id key silently drops the same imported Word
   * comment or reply in a second document. See `surfacedIds`.
   */
  documentId: string;
  /**
   * Stamps `alreadyPushed` — advisory, never a gate. Production passes
   * `wasEmittedViaChannelInDocument` bound to THIS document (PR #2225 review):
   * the bare `wasEmittedViaChannel` answers for a push in ANY document, and
   * since #2187 the same imported comment arrives once per document. A
   * `() => false` stand-in silently stops the stamp for every
   * channel-connected session.
   */
  wasChannelEmitted: (payloadId: string) => boolean;
  /**
   * The last gate on every item, run after the privacy and status gates and
   * directly before the push and the ledger stamp (PR #2225 review). `null`
   * means the item is neither returned nor stamped, so it is retried on the
   * next poll and never marked delivered. Production checks the item against
   * the bucket's own output schema — the one the SDK validates the whole
   * response with, which is why a single malformed client-written record used
   * to fail every item in the poll after they had all been stamped. Because it
   * runs after the gates, a held or private record is never counted.
   *
   * Otherwise it returns what is SENT (#2465): the item as that schema's
   * strip-mode parse returns it, so a key the advertised schema does not
   * declare (a stale `heldInSolo`, an `agentIdentity`, a stray nested in
   * `range`) is removed rather than sent to a client that rejects the whole
   * response over it. Callers push the returned value, never their own `item`.
   * Tests pass `(_bucket, item) => item`.
   */
  admit: <T extends InboxItem>(bucket: InboxBucket, item: T) => T | null;
}

/** The three document-scoped `tandem_checkInbox` buckets an item is admitted to. */
export type InboxBucket = "userActions" | "userResponses" | "userReplies";

/** An item of one of those buckets. */
export type InboxItem = InboxUserAction | InboxUserResponse | InboxUserReply;

/**
 * A user comment in the checkInbox `userActions` bucket.
 *
 * Both optional flags are `true`-only, matching `z.literal(true).optional()` in
 * `output-schemas.ts`. That is load-bearing, not cosmetic: the MCP SDK hard-
 * validates structured output against the declared schema and throws
 * `ProtocolError(InvalidParams)` on a mismatch, which fails the WHOLE checkInbox
 * response rather than dropping the field. Widening either to `boolean` would let
 * `edited: false` typecheck and then blow up at runtime.
 *
 * A note here used to add that tests could not catch it either, "since tsconfig
 * includes only `src/`". That was true when it was written and is not now:
 * #1616 put the test tree under `tsconfig.tests.{node,client,e2e}.json` and
 * gated it in CI as `typecheck:tests`, so a `{ edited: false }` literal in a
 * spec now fails the build before it can run. The narrowing still earns its
 * place; it is the backstop behind it that changed.
 */
export type InboxUserAction = Annotation & {
  textSnippet: string;
  /** The document this item belongs to (#2187: a default poll spans every open one). */
  documentId: string;
  /** Set when re-surfaced after a user edit. Never `false` — omitted instead. */
  edited?: true;
  /** Also emitted as a channel event. A hint, not proof of delivery. */
  alreadyPushed?: true;
};

export interface InboxUserReply {
  id: string;
  annotationId: string;
  author: "user";
  text: string;
  timestamp: number;
  textSnippet: string;
  /** The document this item belongs to (#2187). */
  documentId: string;
  /** Also emitted as a channel event. A hint, not proof of delivery. */
  alreadyPushed?: true;
}

/** A user accept/dismiss in the checkInbox `userResponses` bucket. */
export type InboxUserResponse = Annotation & { textSnippet: string; documentId: string };
