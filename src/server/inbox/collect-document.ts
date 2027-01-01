/**
 * One document's share of a poll.
 */
import { selectionFingerprint } from "../../shared/selection-fingerprint.js";
import type { Annotation, AnnotationReply } from "../../shared/types.js";
import { isClaudeFacing } from "../annotations/projection.js";
import { finiteOrNull } from "../annotations/thread-handled.js";
import { wasEmittedViaChannelInDocument } from "../events/queue.js";
import { channelVisibleReplies } from "../mcp/annotations.js";
import { deliveryRegistry, type RegistryEntry, type ScopeView } from "../mcp/inbox-cursor.js";
import { hideFromAI, type ModeState } from "../mode.js";
import { selectionMayBeHanded } from "../models/local-period.js";
import { collectInboxUserReplies, processInboxAnnotations } from "./annotations.js";
import type { DocumentLedgers } from "./ledgers.js";
import { inboxLedgerKey, ledgerKey } from "./state.js";
import {
  ACTIVITY_SELECTION_CAP,
  type DocumentInbox,
  type DocumentStore,
  emptyActivity,
  type InboxActivity,
  type InboxPollContext,
  safeSlice,
} from "./types.js";

/**
 * The document-scoped half of a `tandem_checkInbox` pass: the three annotation
 * buckets and, when `withActivity`, `activity` — all read from `store`. Chat is
 * NOT here — it lives in CTRL_ROOM and is read by the handler whether or not a
 * document is open.
 *
 * `withActivity` is false for the background documents of a default poll
 * (#2187): only the active document's activity is returned. `admit` is the last
 * gate on every item (see `InboxPollContext.admit`).
 *
 * The ledgers decide what counts as already returned: the shared, staged ones
 * for a cursor-less poll (`ledgers.commit` applies them once the whole response
 * has validated, so a throw anywhere stamps nothing), or the reader's own view
 * for a cursor poll. `allAnnotations` is handed back for the held carry-forward.
 */
export function collectDocumentInbox(
  store: DocumentStore,
  modeState: ModeState,
  withActivity: boolean,
  admit: InboxPollContext["admit"],
  ledgers: DocumentLedgers,
  /** Told the document's records before anything is collected (the notice rule). */
  onAnnotations?: (allAnnotations: Annotation[]) => void,
): DocumentInbox & { allAnnotations: Annotation[] } {
  const allAnnotations = store.listAnnotations();
  onAnnotations?.(allAnnotations);
  // Nothing to surface and no activity wanted: skip the full-text walk. A
  // default poll reaches every open document, most of them quiet.
  if (!withActivity && allAnnotations.length === 0) {
    return {
      userActions: [],
      userResponses: [],
      userReplies: [],
      activity: emptyActivity(),
      allAnnotations,
    };
  }
  const fullText = store.getText();

  // Refresh only unsurfaced annotations, in the one batch
  // `YDocStore.refreshAnnotations` owns the transaction for (its docblock
  // carries why the callee owns it). The inbox surfacer doesn't currently
  // distinguish refresh outcomes; a future enhancement could route
  // `degraded` / `failed` annotations into a separate notification.
  //
  // **This calls the exported function rather than the private one, and
  // that is the point of Unit 8j-2's A2.** The selection loop used to be
  // duplicated here, inline inside a `store.transactMcp`, while every
  // ledger/Solo/dedup spec drove the exported copy. One loop now.
  //
  // ONE context object for both collectors (#1702). `modeState` is the
  // mode resolved for THIS poll, so the Solo hold reflects the user's
  // current setting and not a fallback; handing the same object to both
  // buckets is what keeps them from drifting apart. See `InboxPollContext`.
  const pollCtx: InboxPollContext = {
    modeState,
    documentId: store.documentId,
    // Scoped to THIS document (PR #2225 review): since #2187 the same imported
    // comment open in two files arrives twice, and a bare-id lookup stamped
    // `alreadyPushed` on the copy nothing had pushed.
    wasChannelEmitted: (payloadId) => wasEmittedViaChannelInDocument(payloadId, store.documentId),
    admit,
  };
  const { userActions, userResponses } = processInboxAnnotations(
    allAnnotations,
    fullText,
    ledgers.surfaced,
    (anns) => store.refreshAnnotations(anns),
    pollCtx,
  );

  // WS-A2 userReplies bucket — new user replies on comment threads, held in
  // Solo and released on the flip. Uses the full annotation set (not just
  // `unsurfaced`) since a reply can arrive on a long-surfaced comment.
  const userReplies = collectInboxUserReplies(
    allAnnotations,
    fullText,
    store.reconciled(),
    ledgers.replySurfaced,
    pollCtx,
  );

  return {
    userActions,
    userResponses,
    userReplies,
    activity: withActivity ? readActivity(store, fullText) : emptyActivity(),
    allAnnotations,
  };
}

/**
 * The seqs a cursor reader must keep owed in one document after this pass, and
 * the entries no reader may go on counting as delivered.
 *
 * Every entry the reader was owed (above its old mark, held, or — for a fresh
 * reader — unacknowledged) that this pass did NOT hand it is passed by the new
 * mark, so each one is settled here, one of three ways:
 *  - HELD in the cursor, when the item is still at that version and was
 *    withheld only for now: the Solo hold (`hideFromAI`) or an `admit`
 *    refusal. A reader shown nothing in Solo would otherwise lose, for good,
 *    an item another reader was shown before Solo began.
 *  - PASSED for good, when the record has moved on to another `editedAt`: the
 *    new version is a new key, and a ledger reading the old one is what keeps
 *    `edited` and the #1770 status dimension meaningful for a reader that WAS
 *    handed it — which is why the entry is not retired. Known limit: for THIS
 *    reader, which was not, the entry is now seen by its mark, so
 *    `CursorInboxLedger.get` counts it, and a later version of the record is
 *    returned to it with `edited: true` though it never saw the earlier one
 *    (reached when the later version is withheld from it on this pass — the
 *    Solo hold — so nothing is handed in its place). Only the flag is wrong:
 *    the later version has a higher `editedAt`, so it is still owed.
 *    Exactness would mean holding the seq in this cursor for good, the
 *    held-list growth `DeliveryRegistry.retire` explains away.
 *  - RETIRED from the registry, in every other case: the record is deleted,
 *    is a Claude record whose status moved (its key carries the status), is no
 *    longer Claude-facing, or did not pass the gate (a resolved user comment).
 *    Each of those can come back at the SAME version — the user's Undo, a
 *    restore, a record healed to outbound — and a reader whose mark passed it
 *    unhanded would then read it as delivered and never get it. Retiring gives
 *    the returning item a new seq, owed to every reader; the reader that WAS
 *    handed the old one gets a duplicate (see `DeliveryRegistry.retire`). A
 *    single reader is unaffected: what it was handed is never owed to it.
 *
 * Retiring takes effect before the response validates. That is safe because it
 * only ever re-owes: a lower ledger reading admits more, never less.
 */
export function carryHeld(
  documentId: string,
  store: DocumentStore,
  allAnnotations: Annotation[],
  view: ScopeView,
  delivered: ReadonlySet<RegistryEntry>,
  refused: ReadonlySet<RegistryEntry>,
  modeState: ModeState,
  /**
   * The document's handover mark (`InboxPollScope.settledThrough`; 0 while
   * ownership is off). An annotation entry at or below it is a notice a
   * handover kept: neither held nor retired here, whatever its record does
   * now, so the entry the notice rule depends on stays in the registry and a
   * settled notice goes to nobody on this poll or any later one. Whether it
   * stays settled is the notice rule's to decide (`settleNotices`), never a
   * pass's by passing it.
   */
  settledThrough: number,
): Set<number> {
  const owed = deliveryRegistry
    .unseenIn(documentId, view)
    .filter(
      (entry) => !delivered.has(entry) && !(entry.kind === "a" && entry.seq <= settledThrough),
    );
  const held = new Set<number>();
  if (owed.length === 0) return held;
  let annotations: Map<string, Annotation> | undefined;
  let replies: Map<string, AnnotationReply> | undefined;
  const retire: RegistryEntry[] = [];
  for (const entry of owed) {
    if (entry.kind === "a") {
      annotations ??= new Map(allAnnotations.map((a) => [inboxLedgerKey(documentId, a), a]));
      const ann = annotations.get(entry.base);
      if (ann && (ann.editedAt ?? 0) !== entry.editedAt) continue;
      if (ann && isClaudeFacing(ann) && (hideFromAI(ann, modeState) || refused.has(entry))) {
        held.add(entry.seq);
      } else {
        retire.push(entry);
      }
    } else if (entry.kind === "r") {
      if (!replies) {
        replies = new Map();
        // One token for the whole pass: reconciling is a full scan of the map.
        const reconciled = store.reconciled();
        for (const ann of allAnnotations) {
          for (const reply of channelVisibleReplies(reconciled, ann)) {
            replies.set(ledgerKey(documentId, reply.id), reply);
          }
        }
      }
      const reply = replies.get(entry.base);
      if (reply && (hideFromAI(reply, modeState) || refused.has(entry))) held.add(entry.seq);
      else retire.push(entry);
    }
  }
  for (const entry of retire) deliveryRegistry.retire(entry);
  return held;
}

/**
 * The span `[from, to)` of `text` a selection record names, or null unless it
 * is a non-empty span lying wholly inside `text`. Narrowed BEFORE hashing so
 * the span #1997's check hashes is exactly the span reported: `slice` wraps a
 * negative start and truncates a fraction where `safeSlice` clamps, so a
 * forged record could otherwise pass the check on one span and report
 * another. The editor never writes such values.
 */
function recordedSpan(
  text: string,
  from: unknown,
  to: unknown,
): { from: number; to: number; text: string } | null {
  if (typeof from !== "number" || typeof to !== "number") return null;
  if (!Number.isInteger(from) || !Number.isInteger(to)) return null;
  if (from < 0 || from >= to || to > text.length) return null;
  return { from, to, text: text.slice(from, to) };
}

/** The `activity` object for `store`, whose flat text is `fullText`. */
function readActivity(store: DocumentStore, fullText: string): InboxActivity {
  // Current user activity. `getUserAwareness()` is typed rather than a
  // `getMap` returning the raw Y.Map — a map accessor would be the `ydoc`
  // hatch under a new name.
  //
  // Its types are a CAST, not a check: both records are client-written. So
  // every field below is narrowed to what the output schema declares (PR #2225
  // review) — a bad value fails the SDK's validation of the WHOLE response,
  // the chat and every document's items with it, not just this field.
  const { selection, activity } = store.getUserAwareness();

  const span = recordedSpan(fullText, selection?.from, selection?.to);
  // #1997: report the selection only while the text at the recorded offsets
  // is still the text the user selected. Nothing re-records the selection of
  // a document no editor is showing (a background tab, no browser open), so
  // an edit there used to slice whatever had moved under the old offsets. The
  // record's own `selectedText` is NOT the snapshot: it is `textBetween`,
  // truncated, and omits heading prefixes (#1631), so it disagrees with the
  // flat slice on ordinary selections. The editor stores a fingerprint of the
  // flat slice instead. Hash the WHOLE span — never `safeSlice`'s truncated
  // copy. A record with no fingerprint (saved before #1997) fails closed.
  const holds =
    span !== null &&
    typeof selection?.textFingerprint === "string" &&
    selection.textFingerprint === selectionFingerprint(span.text);
  // #1123 A2 (decision 11): a selection whose stamp is the
  // one recorded at the switch back or at boot is held, exactly as #1997's
  // check withholds — until the user makes a new one.
  const handable = holds && selectionMayBeHanded(store.documentId, selection?.timestamp);
  const selectedText = handable
    ? safeSlice(fullText, span.from, span.to, ACTIVITY_SELECTION_CAP)
    : null;
  const selectionRange = handable ? { from: span.from, to: span.to } : null;
  // #1624: the selection record's own timestamp. `cursor`/`lastEdit` come
  // from a DIFFERENT record (`Y_MAP_ACTIVITY`), so without this the two
  // halves of `activity` read as one snapshot while having independent
  // ages. Null whenever `selectedText` is null — including when #1997's
  // check withholds it — but NOT only then: a record with no numeric
  // `timestamp` yields a real `selectedText` beside a null `selectionAt`, so
  // a null here must never be read as "no selection".
  const selectionAt = handable ? finiteOrNull(selection?.timestamp) : null;

  return {
    documentId: store.documentId,
    isTyping: activity?.isTyping === true,
    cursor: finiteOrNull(activity?.cursor),
    lastEdit: finiteOrNull(activity?.lastEdit),
    selectedText,
    selectionRange,
    selectionAt,
  };
}
