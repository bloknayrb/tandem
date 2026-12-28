/**
 * The inbox's module state: the legacy surfaced ledgers and their keys, the quiet-document record, the test faults, and the hand-over of a document's inbox.
 */
import * as Y from "yjs";
import { z } from "zod";
import { Y_MAP_ANNOTATIONS } from "../../shared/constants.js";
import type { Annotation } from "../../shared/types.js";
import { getCurrentDoc } from "../mcp/document.js";
import { YDocStore } from "../mcp/document-store.js";
import { deliveryRegistry, documentItemKey, type ScopeView } from "../mcp/inbox-cursor.js";
import { describeIssues, printableId } from "../mcp/inbox-log-format.js";
import type { ModeState } from "../mode.js";
import { getDocument } from "../yjs/provider.js";

/**
 * Which annotations have been surfaced to Claude via a CURSOR-LESS checkInbox
 * (the legacy contract; a cursor reader's position lives in its cursor, see
 * `inbox-cursor.ts`). Value = lastSurfacedEditedAt (0 for unedited), so an edit
 * re-surfaces.
 *
 * Keys are `${documentId}:${annotationId}` — DOCUMENT-SCOPED, and that is
 * load-bearing rather than defensive. Imported annotation ids are
 * deterministic across files by design: the id hashes only
 * commentId + range + body text, with no path, so re-importing the same file
 * dedupes. The consequence is that the SAME imported comment living in two open
 * files carries ONE id. Under a bare-id key, promoting it in document A
 * surfaced it and promoting it in document B was silently dropped — one client,
 * no restart, no multi-session involved. Promotion bumps `rev`, not `editedAt`,
 * so the re-surface hatch below never fired either.
 *
 * Scope on the document ID (the Hocuspocus room), never on `filePath` or
 * `docHash`: rename keeps the id and swaps the path, so a path-derived key would
 * strand the whole ledger and re-surface every annotation in the document.
 */
export const surfacedIds = new Map<string, number>();

/**
 * WS-A2: separate ledger for user replies surfaced via the userReplies bucket.
 * Kept distinct from surfacedIds because reply IDs and annotation IDs share no
 * namespace guarantee and their surfacing rules differ.
 *
 * Same `${documentId}:${replyId}` scoping, for the same reason and MORE
 * urgently: an imported reply's id is deterministic across files exactly like
 * its annotation's, and this ledger is a plain Set with no edit dimension —
 * so a cross-document collision here has no escape hatch at all. The imported
 * thread in two files loses its replies in the second one for the whole
 * server run.
 */
export const replySurfacedIds = new Set<string>();

/** Ledger key. See `surfacedIds` for why the document scope is required. */
export function ledgerKey(documentId: string, itemId: string): string {
  return documentItemKey(documentId, itemId);
}

/**
 * The ANNOTATION ledger key (#1770), which adds a status dimension for Claude's
 * own records.
 *
 * The ledger keys on `editedAt` alone, and the client's Undo writes
 * `status: "pending"` without touching it (`useAnnotationReview.svelte.ts`). So
 * accept → poll → undo → dismiss → poll returned `userResponses: []`: the
 * dismissal was never reported, because the id had already been surfaced at a
 * newer-or-equal `editedAt`. Appending the status, and a dismissal's reason
 * (text deleted, Ctrl+Z, then dismissed by hand), makes it a fresh key. Not
 * `rev`: neither the client's resolve nor its undo write bumps it.
 *
 * Claude-authored only. A user COMMENT keeps the bare-id key — its bucket is
 * `userActions`, whose whole re-surface rule is the `editedAt` comparison, and
 * a status dimension there would re-report a comment on every status change.
 *
 * Known limit: accept → undo → accept is not re-reported, because the key
 * repeats. Claude's last report equals the final state, which is the property
 * that matters.
 */
export function inboxLedgerKey(
  documentId: string,
  ann: Pick<Annotation, "id" | "author" | "status" | "dismissReason">,
): string {
  const base = ledgerKey(documentId, ann.id);
  const why = ann.status === "dismissed" && ann.dismissReason ? `:${ann.dismissReason}` : "";
  return ann.author === "claude" ? `${base}#${ann.status}${why}` : base;
}

/**
 * Bumped by {@link resetInbox}. A quiet-document skip entry records the
 * generation it was taken under, so one recorded against a ledger that has since
 * been emptied never matches (see `quietDocs`).
 */
export let ledgerGeneration = 0;

/**
 * Reset surfaced IDs and the cursor registry (exported for testing). A new
 * registry epoch makes every outstanding cursor read as fresh.
 */
export function resetInbox(): void {
  surfacedIds.clear();
  replySurfacedIds.clear();
  deliveryRegistry.reset();
  ledgerGeneration += 1;
  handoverReadFailureLoggedAt = 0;
}

/** When the handover's annotation-read failure was last logged (one line a minute). */
let handoverReadFailureLoggedAt = 0;

/** Fixed text: nothing from the error, the document or its records. */
const HANDOVER_READ_FAILED =
  "[Tandem] an ownership handover found the document's annotations unreadable (or the document not open), so every item on it is owed again, accept and dismiss notices included (they may repeat).";

/**
 * The keys on `documentId` that are a CURRENT accept/dismiss notice: the key
 * of a current Claude-authored annotation at its current status, **unless any
 * other current record on the document has that key** — whatever that
 * record's type, audience or author, a malformed one included. Keys alone
 * cannot tell a notice from a comment: annotation ids are client-written, so
 * a user comment whose id ends `#accepted` has the very key of a notice. And
 * the colliding record need not be a comment now to be one later (a note, a
 * highlight, a private comment), so any record with the key gives it up: when
 * in doubt the key is forgotten, which costs one duplicate notice. (A
 * colliding record that is DELETED at the handover cannot be seen here.)
 *
 * Null when the annotations cannot be read (the document is not open, its
 * Y.Doc is gone, or the read throws). Nothing here creates a document or
 * writes one: the Y.Doc comes from the non-creating getter.
 */
function currentNoticeKeys(documentId: string, ydoc: Y.Doc | undefined): Set<string> | null {
  try {
    const doc = getCurrentDoc(documentId);
    if (!doc || !ydoc) return null;
    const annotations = new YDocStore(ydoc, doc.filePath, doc.id).listAnnotations();
    return noticeKeysAmong(documentId, annotations, ydoc);
  } catch {
    return null;
  }
}

/**
 * The rule {@link currentNoticeKeys} states, over records already read: the
 * handover and the notice rule's per-pass walk ({@link settleNotices}) share
 * it, so the two can never disagree on what a notice key is. Reads the raw
 * annotation map too, so a record the sanitising read skips as malformed
 * (its map key, and its raw `value.id` when that differs) still counts as a
 * colliding record.
 */
export function noticeKeysAmong(
  documentId: string,
  annotations: readonly Annotation[],
  ydoc: Y.Doc,
): Set<string> {
  // How many current Claude records have each notice key: two with one key
  // (the same id under two map keys) are each other's "other record".
  const claimed = new Map<string, number>();
  for (const ann of annotations) {
    if (ann.author !== "claude") continue;
    const key = inboxLedgerKey(documentId, ann);
    claimed.set(key, (claimed.get(key) ?? 0) + 1);
  }
  const keys = new Set<string>();
  for (const [key, count] of claimed) if (count === 1) keys.add(key);
  // Every record's bare-id key, read from the map itself so that a record
  // the sanitising read skips as malformed still counts. A Claude record's
  // own bare key is never its notice key (that one carries the status).
  for (const ann of annotations) keys.delete(ledgerKey(documentId, ann.id));
  ydoc.getMap(Y_MAP_ANNOTATIONS).forEach((value, mapKey) => {
    keys.delete(ledgerKey(documentId, mapKey));
    const id = (value as { id?: unknown } | null)?.id;
    if (typeof id === "string") keys.delete(ledgerKey(documentId, id));
  });
  return keys;
}

/**
 * The inbox half of an ownership handover (#2358, ADR-054; ownership design
 * §6.3's rule): the document's ownership just left a record, so every user
 * comment and user thread reply any poll was handed there stops counting as
 * seen, for every reader — a cursor reader whatever its mark, a fresh one, a
 * cursor-less one. It hands nothing itself: each later hand-out goes through
 * the collectors and every gate they apply, which is why this applies **no
 * gate of its own** (a record that is held, private or resolved now and
 * qualifies later must not be lost because it was skipped here, and
 * forgetting an item the collectors will never hand out reveals nothing).
 *
 * Accept and dismiss notices about Claude's own annotations keep their
 * entries and cursor-less keys ({@link currentNoticeKeys}); when in doubt a
 * key is forgotten, which costs one duplicate. A handled thread entry
 * (#2360 PR B) is retired like any other: the handled filter, which reads
 * persisted `answers` on every pass, keeps it from being handed out while it
 * stays handled, and if its mark is ever lost (a load sweep strips an
 * untrusted `answers`) the item is owed again rather than read as delivered
 * for good. The mark the ownership module
 * writes right after this makes every kept notice settled (the notice rule,
 * {@link settleNotices}), so a kept cursor-less key with no live entry is
 * registered here first.
 *
 * **Reached only through the ownership module's seam**, which `index.ts`
 * wires at boot and which nothing calls while ownership is off; this file
 * reads no flag (`tests/server/ownership-source-pins.test.ts`). Synchronous,
 * and it makes no Y.Doc write and emits nothing on any push path.
 *
 * The order errs toward a duplicate hand-out if a step fails: after the
 * annotation read (and its log line, if it failed), the quiet records go
 * first (so the document is at least read again), then the registry, then
 * the cursor-less ledgers.
 */
export function handOverDocumentInbox(documentId: string): void {
  const ydoc = getDocument(documentId);
  const read = currentNoticeKeys(documentId, ydoc);
  const notices = read ?? new Set<string>();
  if (read === null) {
    const now = Date.now();
    if (now - handoverReadFailureLoggedAt >= 60_000) {
      handoverReadFailureLoggedAt = now;
      console.error(HANDOVER_READ_FAILED);
    }
  }

  // No reader may skip this document on a quiet record made before now
  // (ownership design R4.5). The state and its transaction listener stay:
  // deleting the state would attach a second listener when it is next seen.
  const state = ydoc ? quietDocs.get(ydoc) : undefined;
  if (state) {
    state.quiet.legacy = null;
    state.quiet.cursor = null;
  }

  // Cursor readers: forget the entries, so the item gets a new seq above
  // every mark the next time the collectors hand it out.
  deliveryRegistry.retireWhere(
    documentId,
    (entry) => entry.kind === "r" || !notices.has(entry.base),
  );

  // Cursor-less readers. By key prefix, not from the registry's entries: these
  // ledgers can hold a key whose registry entry `carryHeld` already retired.
  // A document id holds no colon (`docIdFromPath`), so the prefix is exact.
  const prefix = ledgerKey(documentId, "");
  for (const [key, editedAt] of [...surfacedIds]) {
    if (!key.startsWith(prefix)) continue;
    if (!notices.has(key)) {
      surfacedIds.delete(key);
      continue;
    }
    // A kept notice a cursor-less poll was handed whose registry entry is
    // gone (a pass retired it while its status was away, and it came back):
    // registered here, below the mark this handover writes, so the notice
    // rule settles it for cursor readers too (the notice-rule PR). One
    // `assign` per such key, inside the walk this step already makes.
    if (!deliveryRegistry.lookup("a", key, editedAt)) {
      deliveryRegistry.assign("a", documentId, key, editedAt);
    }
  }
  for (const key of [...replySurfacedIds]) {
    if (key.startsWith(prefix)) replySurfacedIds.delete(key);
  }
}

/**
 * This server run's start, as the waiting rule's `writtenSince` (#2358, the
 * restart row; Bryan's pick "Written since boot"): set when this module loads,
 * which is at boot. Read only by the two waiting reads (`documentWaitingInput`
 * in `inbox/waiting.ts`, `owedToFreshReader` in `inbox/chat-settle.ts`) and by
 * the chat side's `message` member (#2358 PR 5d, also `inbox/chat-settle.ts`),
 * which only the ownership module's seams ask (flag on).
 */
export let waitingWrittenSince = Date.now();

/** Tests only: move the waiting rule's boot time (`undefined` turns it off). */
export function setWaitingWrittenSinceForTests(at: number | undefined): void {
  waitingWrittenSince = at ?? Number.NEGATIVE_INFINITY;
}

/** Identity unless a test installed a corruptor (see `setInboxResponseCorruptorForTests`). */
export let responseCorruptorForTests: <T>(response: T) => unknown = (response) => response;

/**
 * Testing-only (#2358, the delivery-rounds PR, R2.4): throws inside the
 * notice step of a committed poll, after its hand-out, so a test can show a
 * poll that throws there closes no delivery round.
 */
export let noticeFaultForTests: (() => void) | undefined;

export function setInboxNoticeFaultForTests(fault: (() => void) | undefined): void {
  noticeFaultForTests = fault;
}

/** Run at the start of a poll's chat commit (both collectors); may throw (the posts PR, R0.7). */
export let chatCommitFaultForTests: (() => void) | undefined;

/** Make a poll's chat commit (`chat.commit`) throw for a test; undefined clears it. */
export function setChatCommitFaultForTests(fault: (() => void) | undefined): void {
  chatCommitFaultForTests = fault;
}

/**
 * Make the next responses fail the backstop schema, for tests of what a
 * failed validation leaves behind. The corruptor's return value is only
 * validated, never sent. No argument restores the identity.
 */
export function setInboxResponseCorruptorForTests(
  corrupt: ((response: Record<string, unknown>) => unknown) | undefined,
): void {
  responseCorruptorForTests = corrupt
    ? (response) => corrupt(response as Record<string, unknown>)
    : (response) => response;
}

/**
 * Drop log lines already written, keyed `(scope, id, editedAt)`, so a record
 * that stays malformed is logged once per process rather than on every poll —
 * an edit re-logs it. Bounded: past the cap it starts over, which costs a
 * repeated line, never a missing one for a new record.
 */
const loggedInboxDrops = new Set<string>();
const LOGGED_INBOX_DROPS_CAP = 1_000;

export function logInboxDrop(
  scope: string,
  what: string,
  item: { id?: unknown; editedAt?: unknown },
  issues: readonly z.core.$ZodIssue[],
): void {
  const key = `${scope}\u0000${String(item.id)}\u0000${String(item.editedAt)}`;
  if (loggedInboxDrops.has(key)) return;
  if (loggedInboxDrops.size >= LOGGED_INBOX_DROPS_CAP) loggedInboxDrops.clear();
  loggedInboxDrops.add(key);
  console.error(
    `[Tandem] tandem_checkInbox left out a malformed ${what} ${printableId(item.id)} (${scope}): ${describeIssues(issues)}`,
  );
}

/**
 * The quiet-document skip (PR #2225 review). A default poll reads every open
 * document; most are quiet, and each pass costs a full annotation collection
 * plus a refresh of every still-unsurfaced record. This lets a BACKGROUND
 * document whose last pass was a quiet fixed point be skipped.
 *
 * Soundness — why a skipped document's re-run would be byte-identical: its last
 * recorded pass returned no item, refused none and did not throw, and it was a
 * FIXED POINT — no transaction changed the document while it ran, so the refresh
 * it performed had nothing left to write. Since then:
 *  - no transaction has changed this Y.Doc INSTANCE (`epoch`). A change counter,
 *    not the state vector: a delete advances no clock, so a state-vector
 *    comparison misses a deleted reply or a deletion that changes what a record
 *    resolves to. A swapped or reopened document is a new instance, so a miss;
 *  - the mode reads the same, so the Solo hold decides every record as it did on
 *    the recorded pass. That is a comparison of two snapshots, nothing more: the
 *    mode lives in CTRL_ROOM, so it can go Solo → Tandem → Solo without moving
 *    this document's counter, and whatever another poll did in between is
 *    invisible to it. Each contract below closes that gap its own way;
 *  - what the reader has been handed can only have GROWN, so an entry can only
 *    remove an item from a pass, never add one. The two contracts say this
 *    differently, so each keeps its own record:
 *    - `legacy` (cursor-less polls): the shared ledger was not reset
 *      (`ledgerGeneration`), and between resets a POLL only ever adds entries
 *      to it — named polls of this document included. (An ownership handover
 *      removes this document's entries, and clears both of its quiet records
 *      in the same step: `handOverDocumentInbox`.) A skipped legacy pass commits
 *      nothing, so an item a skip passes over is still owed on the next pass
 *      that is not skipped; an interval in another mode cannot lose anything.
 *    - `cursor` (#2064, #2294): the registry epoch is the same; NO entry has
 *      been registered in this document since the recorded pass began
 *      (`maxSeq(id)` is still at most the registry `counter` read before it —
 *      `assign` only ever hands out a seq above the counter, so any new entry,
 *      a retired version registered again included, fails this); and the
 *      reader's mark for this document is at least the mark of the reader whose
 *      pass was recorded, with nothing held. That pass produced and held
 *      nothing, so every version that qualified had an entry seen by that
 *      reader — at or below its mark, not held — and so is seen by this reader
 *      too, and every version that did not qualify still does not. The registry
 *      test is the one that carries the mode gap: unlike a legacy skip, a cursor
 *      skip MOVES the reader's mark for this document to the counter, so a seq
 *      registered meanwhile would be passed unhanded and, in Solo, unheld. That
 *      happens: in a Tandem interval a cursor-less poll, a named poll of this
 *      document, or any poll while it is active can register a version the
 *      recorded Solo pass hid — and a reader that then skips in Solo would read
 *      it as delivered for good. An entry RETIRED since (`carryHeld`) only
 *      re-owes: if its item qualifies it is handed again (a duplicate for this
 *      reader, which had seen it), so skipping misses a duplicate, never an
 *      item. (An ownership handover retires entries of items that ARE owed
 *      again to every reader, so there a skip would miss an item: it clears
 *      this record in the same step, `handOverDocumentInbox`.) A FRESH reader (null mark) is never skipped: what it has seen moves
 *      with other readers' acknowledgements.
 * Everything else the pass reads is in that Y.Doc (annotations, replies), and
 * `admit` is a pure schema check. So the pass would produce nothing again, and
 * write nothing. Never cached: the active document (it supplies `activity`) and
 * any named poll.
 *
 * A record that is refused every poll keeps its document out of the cache, so
 * it stays a refresh candidate on every poll — a cost, never a loss.
 */
interface QuietRecord {
  epoch: number;
  mode: ModeState;
}

interface QuietDocState {
  /** Transactions that changed this Y.Doc instance since the listener attached. */
  epoch: number;
  /** The last quiet fixed point each contract's default poll committed, if any. */
  quiet: {
    legacy: (QuietRecord & { ledgerGeneration: number }) | null;
    /**
     * `counter` is the registry counter read before the recorded pass ran:
     * every entry in this document then had a seq at or below it.
     */
    cursor: (QuietRecord & { registryEpoch: string; mark: number; counter: number }) | null;
  };
}

const quietDocs = new WeakMap<Y.Doc, QuietDocState>();

/**
 * The document's change counter, attaching it on first sight. `afterTransaction`
 * rather than `update`: `changed` / `deleteSet` say whether a transaction changed
 * anything at all, local writes included, and an empty transaction leaves the
 * counter alone — so a refresh with nothing to write does not defeat the
 * fixed-point test.
 */
export function quietDocState(ydoc: Y.Doc): QuietDocState {
  const known = quietDocs.get(ydoc);
  if (known) return known;
  const state: QuietDocState = { epoch: 0, quiet: { legacy: null, cursor: null } };
  ydoc.on("afterTransaction", (tr: Y.Transaction) => {
    if (tr.changed.size > 0 || tr.deleteSet.clients.size > 0) state.epoch += 1;
  });
  quietDocs.set(ydoc, state);
  return state;
}

/** `view` is the reader's position in this document, or null for a cursor-less poll. */
export function isQuietSkip(
  documentId: string,
  state: QuietDocState,
  modeState: ModeState,
  view: ScopeView | null,
): boolean {
  if (view === null) {
    const quiet = state.quiet.legacy;
    return (
      quiet !== null &&
      quiet.epoch === state.epoch &&
      quiet.mode === modeState &&
      quiet.ledgerGeneration === ledgerGeneration
    );
  }
  const quiet = state.quiet.cursor;
  return (
    quiet !== null &&
    quiet.epoch === state.epoch &&
    quiet.mode === modeState &&
    quiet.registryEpoch === deliveryRegistry.epoch &&
    // Nothing registered in this document since the recorded pass — see the
    // `cursor` arm of the soundness argument above for why the mode alone
    // cannot stand in for this.
    deliveryRegistry.maxSeq(documentId) <= quiet.counter &&
    view.mark !== null &&
    view.mark >= quiet.mark &&
    view.held.size === 0
  );
}
