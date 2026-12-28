/**
 * A poll over every document in scope, and the cursor it hands back.
 */
import { z } from "zod";
import type { Annotation } from "../../shared/types.js";
import { getCurrentDoc, getOpenDocs } from "../mcp/document.js";
import { getDocumentStore } from "../mcp/document-store.js";
import {
  deliveryRegistry,
  type ReaderCursor,
  type RegistryEntry,
  type ScopeView,
} from "../mcp/inbox-cursor.js";
import {
  inboxUserReplySchema,
  userActionSchema,
  userResponseSchema,
} from "../mcp/output-schemas.js";
import type { ModeState } from "../mode.js";
import { getDocument, getOrCreateDocument } from "../yjs/provider.js";
import { carryHeld, collectDocumentInbox } from "./collect-document.js";
import {
  CursorInboxLedger,
  CursorReplyLedger,
  type DocumentLedgers,
  HandledReplyLedger,
  type HandledThreadKeys,
  HandledThreadLedger,
  handledThreadKeysAmong,
  legacyLedgers,
  NOTHING_HANDLED,
  type NoticeSettlement,
  type PassLog,
  SettledNoticeLedger,
  settleNotices,
  undoPassOn,
} from "./ledgers.js";
import {
  inboxLedgerKey,
  isQuietSkip,
  ledgerGeneration,
  ledgerKey,
  logInboxDrop,
  quietDocState,
} from "./state.js";
import {
  type DocumentInbox,
  emptyActivity,
  type InboxBucket,
  type InboxPollContext,
  type InboxUserAction,
  type PollScope,
  viewOf,
} from "./types.js";

/** The SDK's own schema for each document bucket — what `admit` checks an item against. */
const INBOX_BUCKET_SCHEMAS = {
  userActions: userActionSchema,
  userResponses: userResponseSchema,
  userReplies: inboxUserReplySchema,
} satisfies Record<InboxBucket, z.ZodTypeAny>;

/** Everything document-scoped one `tandem_checkInbox` call returns. */
interface InboxDocumentsPass extends DocumentInbox {
  /** The document `activity` describes (named, or active); null if none. */
  activityDocumentId: string | null;
  /** Whether any open document was read; false means only chat is shown. */
  readAnyDocument: boolean;
  /** Ids of documents a default poll skipped because their pass threw. */
  unreadable: string[];
  /** Per document, how many items `admit` refused (PR #2225 review). */
  dropped: Map<string, number>;
  /**
   * Cursor polls only: every document this pass read (or soundly skipped as
   * quiet), with the seqs the reader must keep owed there (`carryHeld`).
   */
  readDocuments: Map<string, Set<number>>;
  /**
   * Flag on: the documents this poll left out because they are not the
   * caller's to answer (scope `"neither"`). Never read: no item collected,
   * refreshed or registered, no store opened.
   */
  excluded: string[];
  /** Flag on: the documents whose pass returned at least one item. */
  yielded: Set<string>;
  /**
   * Every document this pass read (#2358, the delivery-rounds PR, the
   * brief's Terms): its pass ran and did not throw, or the quiet-document
   * skip passed over it (its last pass was a quiet fixed point). Never an
   * excluded document, one whose scope read failed, one with no store, or
   * one whose pass threw. Read only while delivery rounds are keyed.
   */
  read: Set<string>;
  /**
   * Flag on, the notice rule: per document, the settled marks this pass saw
   * change (`NoticeSettlement.ended`), ended by the commit only where the
   * poll read the document as its holder (`endObservedNotices`).
   */
  noticeEnds: Map<string, RegistryEntry[]>;
  /**
   * Apply every read document's staged ledger writes and quiet-skip records.
   * Call only once the whole response has validated.
   */
  commit: () => void;
}

/**
 * Read the documents one `tandem_checkInbox` call covers: the named one, or —
 * with no id (#2187) — every open document, the active one first.
 *
 * A default poll used to read only the active document, so a comment on a
 * background tab came back as "No new actions." — indistinguishable from a
 * quiet poll — and the supervisor's wake for it landed on an empty inbox.
 *
 * On a default poll a document whose pass throws is skipped — resolving its
 * store included (PR #2225 review) — so one document that cannot be read no
 * longer takes every other document's items AND the chat down with it. Its
 * staged ledger writes are dropped with it. The id is reported and the error
 * goes to stderr alone: it can carry record text, notes included (ADR-027). A
 * named poll rethrows to the error boundary, as before.
 *
 * `reader` is the caller's cursor, or null for a cursor-less poll. Nothing here
 * is durable until the caller runs `commit()`.
 */
export function collectInboxDocuments(
  requestedId: string | undefined,
  modeState: ModeState,
  reader: ReaderCursor | null,
  scope: PollScope,
  log: PassLog,
): InboxDocumentsPass {
  // `getCurrentDoc` resolves only an OPEN document, so this is open or null.
  const activityDocumentId = requestedId ?? getCurrentDoc()?.id ?? null;
  const order =
    requestedId !== undefined
      ? [requestedId]
      : [
          ...(activityDocumentId !== null ? [activityDocumentId] : []),
          ...[...getOpenDocs().keys()].filter((id) => id !== activityDocumentId),
        ];

  const commits: Array<() => void> = [];
  const pass: InboxDocumentsPass = {
    userActions: [],
    userResponses: [],
    userReplies: [],
    activity: emptyActivity(),
    activityDocumentId,
    readAnyDocument: false,
    unreadable: [],
    dropped: new Map(),
    readDocuments: new Map(),
    excluded: [],
    yielded: new Set(),
    read: new Set(),
    noticeEnds: new Map(),
    commit: () => {
      for (const commit of commits) commit();
    },
  };
  for (const id of order) {
    const isActivityDocument = id === activityDocumentId;
    // This reader's position in this document; null on a cursor-less poll.
    const view = reader ? viewOf(reader, id) : null;
    // Ownership scope (flag on; the scope PR, design §6.2). Decided before
    // the store is resolved, so an excluded document's store is never opened
    // and it costs no collection work.
    if (scope.scoped) {
      const standing = scope.scopeOf(id);
      if (standing === "neither") {
        // Not this caller's to answer: not read, and on a default poll read
        // as empty — its mark moves to the counter with nothing held, so the
        // cursor never grows with another session's documents (R1.2). On a
        // document another record holds, whatever the mark passes was
        // registered for that owner, and the handover retires it (notices
        // apart) whenever ownership moves. On one nobody holds (excluded while
        // mid-write, under a blocking loss, or for a caller with no record) the
        // only live entries are notices a handover kept and what a failed
        // handover's inbox half left behind; the mark passes those without the
        // retire step a read would take (ADR-054's scope amendment names this
        // bound). A named poll leaves every position where it was.
        pass.excluded.push(id);
        if (view && requestedId === undefined) pass.readDocuments.set(id, new Set());
        // Still named, its content empty: never "none is active" (R1.10).
        if (isActivityDocument) pass.activity = { ...emptyActivity(), documentId: id };
        continue;
      }
      if (standing === "unread") {
        // The scope read itself failed: read as a pass that threw, so the
        // reader keeps its position here and loses nothing it was owed.
        pass.readAnyDocument = true;
        pass.unreadable.push(id);
        if (isActivityDocument) pass.activity = { ...emptyActivity(), documentId: id };
        continue;
      }
      log.counterBefore.set(id, deliveryRegistry.counter);
    }
    // Cursor polls: which registry entries this pass handed over, and which
    // ones `admit` refused (they stay owed — see `carryHeld`).
    const delivered = new Set<RegistryEntry>();
    const refusedEntries = new Set<RegistryEntry>();
    // Refusals are merged into the pass only if this document's pass returns:
    // one that throws is reported as unreadable, whole.
    let refused = 0;
    const admit: InboxPollContext["admit"] = (bucket, item) => {
      const checked = INBOX_BUCKET_SCHEMAS[bucket].safeParse(item);
      // What is SENT is the parse's output, not `item` (#2465). A strip-mode
      // parse of the bucket's own schema returns the same type with every key
      // the schema does not declare removed, at every depth (the bucket
      // schemas carry no transform, default or coercion, so nothing else
      // changes; `relRange.fromRel`/`toRel` are `z.unknown()` and pass through
      // as they are). A client that validates against the advertised schema
      // (additionalProperties: false) would otherwise reject the WHOLE
      // response over one stray key, such as a stale `heldInSolo` marker. It
      // is a new object: nothing here deletes a key from `item`, whose nested
      // objects are shared with the stored record. Not the whole-response
      // backstop's parsed copy instead: with ownership on the response is
      // changed after the backstop runs (notices drained into `ownership`, a
      // note appended to `summary`), and the backstop parses a test hook's
      // copy, so its output would be stale.
      if (checked.success) return checked.data as unknown as typeof item;
      logInboxDrop(`document ${id}`, `${bucket} item`, item, checked.error.issues);
      refused += 1;
      if (view) {
        const entry =
          bucket === "userReplies"
            ? deliveryRegistry.lookup("r", ledgerKey(id, String(item.id)), 0)
            : deliveryRegistry.lookup(
                "a",
                inboxLedgerKey(id, item as InboxUserAction),
                (item as InboxUserAction).editedAt ?? 0,
              );
        if (entry) refusedEntries.add(entry);
      }
      return null;
    };
    const baseLedgers: DocumentLedgers =
      view === null
        ? legacyLedgers(id, scope.scoped ? log : null)
        : {
            surfaced: new CursorInboxLedger(deliveryRegistry, id, view, delivered),
            replySurfaced: new CursorReplyLedger(deliveryRegistry, id, view, delivered),
            // A cursor poll stages nothing: the reader acknowledges by passing
            // the next cursor back.
            commit: () => {},
          };
    // The notice rule (`settleNotices`): only on a document that had a
    // handover this server run, so never while ownership is off (the mark is
    // then 0) and never for a document that never changed hands.
    const settlement: NoticeSettlement = { versions: new Map(), ended: [] };
    const through = scope.settledThrough(id);
    const noticeLedgers: DocumentLedgers =
      through > 0
        ? { ...baseLedgers, surfaced: new SettledNoticeLedger(baseLedgers.surfaced, settlement) }
        : baseLedgers;
    // The handled filter (#2360 PR B; ownership on only): a thread entry a
    // final Claude reply answered is excluded, read once the pass has the
    // document's records.
    let handled: HandledThreadKeys = NOTHING_HANDLED;
    const readHandled = () => handled;
    const ledgers: DocumentLedgers = scope.scoped
      ? {
          ...noticeLedgers,
          surfaced: new HandledThreadLedger(noticeLedgers.surfaced, readHandled),
          replySurfaced: new HandledReplyLedger(noticeLedgers.replySurfaced, readHandled),
        }
      : noticeLedgers;
    const onAnnotations =
      through > 0 || scope.scoped
        ? (all: Annotation[]) => {
            const ydoc = getDocument(id);
            if (!ydoc) return;
            if (scope.scoped) handled = handledThreadKeysAmong(id, all, ydoc);
            if (through > 0) settleNotices(id, through, all, ydoc, settlement);
          }
        : undefined;
    let inbox: ReturnType<typeof collectDocumentInbox>;
    let commitQuiet: (() => void) | undefined;
    try {
      const store = getDocumentStore(id);
      if (!store) continue;
      pass.readAnyDocument = true;
      if (requestedId === undefined && !isActivityDocument) {
        // The quiet skip — see `quietDocs`. Resolved AFTER the store, so it
        // never creates a document, and this one reference serves both epoch
        // reads and the cache key.
        const ydoc = getOrCreateDocument(id);
        const state = quietDocState(ydoc);
        if (isQuietSkip(id, state, modeState, view)) {
          // Sound only with nothing held (see `isQuietSkip`), so nothing to carry.
          if (view) pass.readDocuments.set(id, new Set());
          pass.read.add(id);
          continue;
        }
        const epochBefore = state.epoch;
        // Read BEFORE the pass: an entry the pass itself registers then also
        // fails the skip test, rather than being covered by the record.
        const counterBefore = deliveryRegistry.counter;
        const outsideTransaction = ydoc._transaction === null;
        inbox = collectDocumentInbox(store, modeState, false, admit, ledgers, onAnnotations);
        const produced =
          inbox.userActions.length + inbox.userResponses.length + inbox.userReplies.length;
        // A fixed point: nothing changed the document while the pass ran. Never
        // recorded from inside an open transaction, where the counter cannot
        // move until it closes and so proves nothing. (Recording the BEFORE
        // epoch would refuse a pass that wrote on its own; the test is stated
        // rather than left to that coincidence.)
        const fixedPoint =
          outsideTransaction && ydoc._transaction === null && state.epoch === epochBefore;
        const quiet = fixedPoint && produced === 0 && refused === 0;
        if (view === null) {
          const record = quiet ? { epoch: epochBefore, mode: modeState, ledgerGeneration } : null;
          commitQuiet = () => {
            state.quiet.legacy = record;
          };
        } else {
          const held = carryHeld(
            id,
            store,
            inbox.allAnnotations,
            view,
            delivered,
            refusedEntries,
            modeState,
            through,
          );
          pass.readDocuments.set(id, held);
          const record =
            quiet && held.size === 0 && view.mark !== null
              ? {
                  epoch: epochBefore,
                  mode: modeState,
                  registryEpoch: deliveryRegistry.epoch,
                  mark: view.mark,
                  counter: counterBefore,
                }
              : null;
          commitQuiet = () => {
            state.quiet.cursor = record;
          };
        }
      } else {
        inbox = collectDocumentInbox(
          store,
          modeState,
          isActivityDocument,
          admit,
          ledgers,
          onAnnotations,
        );
        if (view) {
          pass.readDocuments.set(
            id,
            carryHeld(
              id,
              store,
              inbox.allAnnotations,
              view,
              delivered,
              refusedEntries,
              modeState,
              through,
            ),
          );
        }
      }
    } catch (err) {
      // Flag on: what this document's pass registered before it threw would
      // otherwise hide its items from the next reader (R1.7).
      if (scope.scoped) undoPassOn(log, id);
      if (requestedId !== undefined) throw err;
      console.error(`[Tandem] tandem_checkInbox could not read document ${id}:`, err);
      pass.unreadable.push(id);
      // Its position stays where it was (`nextCursor`), so whatever the pass
      // had registered is owed again.
      pass.readDocuments.delete(id);
      // Still the document `activity` describes — empty because it could not
      // be read, not because none is active.
      if (isActivityDocument) pass.activity = { ...emptyActivity(), documentId: id };
      continue;
    }
    commits.push(() => {
      ledgers.commit();
      commitQuiet?.();
    });
    pass.read.add(id);
    pass.userActions.push(...inbox.userActions);
    pass.userResponses.push(...inbox.userResponses);
    pass.userReplies.push(...inbox.userReplies);
    if (
      scope.scoped &&
      inbox.userActions.length + inbox.userResponses.length + inbox.userReplies.length > 0
    ) {
      pass.yielded.add(id);
    }
    if (settlement.ended.length > 0) pass.noticeEnds.set(id, settlement.ended);
    if (refused > 0) {
      pass.dropped.set(id, refused);
    }
    if (isActivityDocument) pass.activity = inbox.activity;
  }
  return pass;
}

/**
 * The cursor this poll hands back: the reader's old position, moved forward
 * over exactly what this poll covered.
 *
 *  - Chat is read on every poll, so its mark becomes the counter, keeping held
 *    only what `admit` refused; the cursor carries this response's chat
 *    hand-out token, if it handed any chat out.
 *  - A document this poll read (or soundly skipped) gets the counter as its
 *    mark, plus its held seqs.
 *  - A document it did NOT read keeps its old position — a named poll of
 *    another document, a document whose pass threw, a closed document. Its
 *    held list is kept whatever the mark does: a held seq is at or below the
 *    mark by construction, so "nothing new above the mark" is no reason to drop
 *    it. Only a held seq whose entry has been retired is dropped (on a default
 *    poll), since it names nothing any more. On a default poll the shared mark moves to the counter, so an unread
 *    document is listed with its old mark unless nothing was registered in it
 *    above that mark (then the new shared mark loses nothing).
 */
export function nextCursor(
  reader: ReaderCursor,
  pass: InboxDocumentsPass,
  chatHeld: Set<number>,
  defaultPoll: boolean,
  chatHandOut: number | undefined,
): ReaderCursor {
  const counter = deliveryRegistry.counter;
  const m = defaultPoll ? counter : reader.m;
  const docs = new Map<string, ScopeView>();
  for (const [id, held] of pass.readDocuments) docs.set(id, { mark: counter, held });
  const unread = new Set(reader.docs.keys());
  if (defaultPoll) for (const id of deliveryRegistry.documentScopes()) unread.add(id);
  for (const id of unread) {
    if (docs.has(id)) continue;
    const old = viewOf(reader, id);
    if (!defaultPoll) {
      docs.set(id, old);
      continue;
    }
    const stillOwed =
      old.mark === null
        ? deliveryRegistry.unseenIn(id, old).length > 0
        : deliveryRegistry.maxSeq(id) > old.mark;
    // A held seq whose entry was retired names nothing: if its item qualifies
    // again it gets a new seq, owed above every mark. Kept, it would list a
    // closed document in this cursor for good.
    const held = new Set([...old.held].filter((seq) => deliveryRegistry.isLive(id, seq)));
    docs.set(id, { mark: stillOwed ? old.mark : m, held });
  }
  return {
    m,
    docs,
    chat: { mark: counter, held: chatHeld },
    ...(chatHandOut !== undefined ? { handOut: chatHandOut } : {}),
  };
}
