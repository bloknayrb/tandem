/**
 * Turning a document's annotations and thread replies into inbox items.
 */
import type { Annotation } from "../../shared/types.js";
import type { ReconciledDoc } from "../annotations/key-identity.js";
import { isClaudeFacing } from "../annotations/projection.js";
import { getAnnotationEditedChannelKey } from "../events/queue.js";
import { channelVisibleReplies } from "../mcp/annotations.js";
import { hideFromAI } from "../mode.js";
import { isLocalModelRecord } from "../models/local-period.js";
import { inboxLedgerKey, ledgerKey } from "./state.js";
import {
  type InboxLedger,
  type InboxPollContext,
  type InboxUserAction,
  type InboxUserReply,
  type InboxUserResponse,
  type ReplyLedger,
  safeSlice,
} from "./types.js";

/**
 * An edit this ledger has not accounted for — **including one on a record the
 * ledger has no entry for at all** (`?? 0`, not `!== undefined`).
 *
 * That second half is the whole point and it is NOT the `edited` re-surface
 * flag. A user comment can be resolved before it was ever surfaced — Claude can
 * learn of it from `tandem_getAnnotations` or the channel and call
 * `tandem_resolveAnnotation` without ever polling `tandem_checkInbox` — and a
 * record rejected by the `userActions` status gate takes no `surfaced.set`, so
 * it can never acquire the entry a "surfaced before, edited since" test needs.
 * Requiring one loses the user's subsequent edit for the life of the process
 * while the observer still emits `annotation:edited` on the channel: push and
 * pull disagree, permanently, which is the exact defect #1826 item 1 removed
 * from the accept path.
 *
 * Residual, and it is a duplicate rather than a loss: an already-edited,
 * resolved user comment surfaces once more after a server restart, because an
 * empty ledger and a never-surfaced record are indistinguishable without
 * durable state. The #1826 population — resolved comments never edited — stays
 * suppressed, since `editedAt` is then absent and `0 > 0` is false. Closing the
 * residual means a durable ledger.
 */
function hasUnaccountedEdit(
  ann: Pick<Annotation, "editedAt">,
  lastSurfacedEditedAt: number | undefined,
): boolean {
  return (ann.editedAt ?? 0) > (lastSurfacedEditedAt ?? 0);
}

/**
 * The two settled end states, enumerated — deliberately NOT spelled as a test
 * against `"pending"` in either direction (review round 3).
 *
 * `Annotation.status` types as the three-value enum, but the stored value is a
 * bare `string`: `sanitizeAnnotation` passes `status` straight through with no
 * normalization, and the annotations Y.Map is writable by any connected client,
 * so an unrecognized status is reachable on a record that reaches both callers
 * below. Both spellings of the `"pending"` test fail such a record CLOSED, and
 * closed here means permanently invisible rather than merely delayed:
 * `=== "pending"` is false, so the gate never admits the comment to
 * `tandem_checkInbox`; `!== "pending"` is true, so the mirror permanently
 * excludes it from range refresh as well. Enumerating the real end states makes
 * an unknown status read as UNSETTLED instead, whose cost is a duplicate.
 *
 * Both callers must go through this. The gate and its mirror have to agree, and
 * one shared predicate is the only thing that keeps them in step.
 */
function isSettledStatus(status: string): boolean {
  return status === "accepted" || status === "dismissed";
}

/**
 * A user comment the `userActions` gate below cannot admit: resolved, with no
 * unaccounted edit. Mirrors the gate — the two must be read together.
 *
 * Deliberately omits the `isClaudeFacing` half of the gate. A record withheld
 * for AUDIENCE is skipped in the loop and also takes no `surfaced.set`, so it
 * too re-enters the candidate set on every poll; excluding it here would key a
 * permanent skip on a field the loop is not the only writer of, and a stored
 * `{comment, private}` record healed to outbound must be able to come back.
 * Status is safe to key on because this predicate re-runs against the live
 * record on every poll and holds no state of its own.
 */
function isSettledUserComment(ann: Annotation, lastSurfacedEditedAt: number | undefined): boolean {
  return (
    ann.author === "user" &&
    ann.type === "comment" &&
    isSettledStatus(ann.status) &&
    !hasUnaccountedEdit(ann, lastSurfacedEditedAt)
  );
}

/** Determine if user is active based on activity data. Exported for testing. */
export function isUserActive(
  activity: { isTyping: boolean; lastEdit: number } | undefined,
): boolean {
  if (!activity) return false;
  return activity.isTyping || Date.now() - activity.lastEdit < 10000;
}

/**
 * Process annotations into inbox buckets.
 * Mutates surfacedIds to track which annotations have been surfaced.
 *
 * **This is the `tandem_checkInbox` handler's own path, not a mirror of it
 * (ADR-035 Unit 8j-2).** Until this unit it was labelled "exported for testing"
 * and had **zero production callers**: the handler called the private
 * {@link processUnsurfacedInboxAnnotations} directly and re-implemented the
 * selection-and-refresh loop below inline, inside its own `store.transactMcp`.
 * 21 call sites across 16 specs drove this copy — a count of CALLS is not a
 * count of specs, and an earlier draft of this line conflated them. A mutation to the handler's *selection* half would
 * still have reddened `annotation-promote-pull-surface.test.ts`, which drives
 * the real tool — but the refresh half was observed by nothing at all.
 *
 * **`refreshAll` is a BATCH, and that is the load-bearing part.** A
 * per-annotation `refreshFn` cannot preserve the single origin-tagged
 * transaction the handler used to open around the whole loop: the natural
 * wiring, `(a) => store.refreshAnnotation(a)`, opens one transaction per record,
 * and the shape one step further — an unwrapped call — is an untagged `map.set`
 * that `audit:origins` cannot see, because it cannot follow a write reached
 * through a helper. Making the callee own the boundary is what removes that as a
 * caller's choice. `YDocStore.refreshAnnotations` is the production
 * implementation; `refreshAnnotation` (singular) no longer exists.
 *
 * **The per-poll values arrive as one {@link InboxPollContext}, every field
 * required (#1702)** — Units 8j-2 and 8j-3 each silently lost one of them while
 * they were positional, defaulted and ordered differently on the two collectors,
 * and the interface plus the tuple pin in `awareness-tools.test.ts` are what
 * now make that drift a type error rather than a reading exercise.
 *
 * **`refreshAll` cannot change the selection, and that is enforced here rather
 * than asked for.** The signature `(anns: Annotation[]) => Annotation[]` says
 * nothing about the relationship between input and output, and the wrong
 * implementations are the plausible ones: `(anns) => store.refreshAnnotations(anns)`
 * is correct, while `(anns) => store.listAnnotationsRefreshed()` — one method
 * along on the same object, same return type, typechecks — hands back the WHOLE
 * collection. The consuming loop does not re-apply the ledger gate (it re-reads
 * `surfaced` only to compute `edited`), so that would re-surface and re-stamp
 * every already-delivered comment on every poll, with no error. Master could not
 * express this: its refresher was per-record and fused into the loop, so set
 * membership was not a callback's to change. The re-key below restores that
 * property.
 */
export function processInboxAnnotations(
  allAnnotations: Annotation[],
  fullText: string,
  surfaced: InboxLedger,
  refreshAll: (anns: Annotation[]) => Annotation[],
  ctx: InboxPollContext,
): {
  userActions: Array<InboxUserAction>;
  userResponses: Array<InboxUserResponse>;
} {
  // Select first, refresh once. The two halves are separable because the
  // selection reads only the pre-refresh records and a stable ledger — a refresh
  // of one annotation cannot change another's selection outcome — so batching
  // costs no fidelity against the per-item loop this replaces.
  const candidates = allAnnotations.filter((raw) => {
    const lastSurfacedEditedAt = surfaced.get(inboxLedgerKey(ctx.documentId, raw));
    // The dedup: already surfaced, nothing new since.
    if (lastSurfacedEditedAt !== undefined && !hasUnaccountedEdit(raw, lastSurfacedEditedAt)) {
      return false;
    }
    // The user arm's status gate, mirrored. Without it a resolved user comment
    // — which fails that gate and therefore takes no `surfaced.set` — re-enters
    // this set on every poll for the life of the process and is re-handed to
    // `refreshAll`, in production a `withMcp` transaction over
    // `refreshAllRanges` that persists range repairs. Mirrored, not moved: the
    // loop keeps its own copy (both are pinned by
    // `tests/server/inbox-ledger-undo.test.ts`) and every other reason a record
    // is skipped stays there. Sound to evaluate pre-refresh because a refresh
    // only improves ranges — it never changes `author`, `type`, `status` or
    // `editedAt`, which is the same property that makes the split legal at all.
    return !isSettledUserComment(raw, lastSurfacedEditedAt);
  });

  // **`candidates` is the answer; `refreshAll` only gets to improve the ranges
  // in it.** Re-keying by id means a refresher that returns extra records cannot
  // add them to the inbox, and one that drops a record degrades to that record's
  // pre-refresh (correct, possibly stale) range rather than losing the surface
  // and the ledger entry for it. Without this the callback decides what Claude
  // sees, which is not what its name or its docblock claims.
  const refreshedById = new Map(refreshAll(candidates).map((a) => [a.id, a]));
  const unsurfaced = candidates.map((c) => refreshedById.get(c.id) ?? c);

  return processUnsurfacedInboxAnnotations(unsurfaced, fullText, surfaced, ctx);
}

/**
 * The private helper's parameter tuple, exported as a TYPE only so
 * `awareness-tools.test.ts` can pin it (#1702). This function is where
 * `modeState` and `wasChannelEmitted` are actually read for userActions and
 * userResponses, and its one caller would compile unchanged against a new
 * defaulted trailing parameter — the 8j-2 shape again, one call deeper than the
 * exported pins reach.
 */
export type ProcessUnsurfacedInboxAnnotationsParameters = Parameters<
  typeof processUnsurfacedInboxAnnotations
>;

function processUnsurfacedInboxAnnotations(
  unsurfaced: Annotation[],
  fullText: string,
  surfaced: InboxLedger,
  ctx: InboxPollContext,
): {
  userActions: Array<InboxUserAction>;
  userResponses: Array<InboxUserResponse>;
} {
  const userActions: Array<InboxUserAction> = [];
  const userResponses: Array<InboxUserResponse> = [];

  for (const ann of unsurfaced) {
    // WS-A2 Solo hold — the gate-before-ledger. A held user record must be
    // skipped BEFORE any `surfaced.set` below; otherwise the dedup ledger is
    // poisoned and the item would be permanently dedup-skipped after release.
    // Held items stay "unsurfaced" and re-appear on the first poll once mode
    // reads tandem (pull-driven release — no explicit replay needed here).
    if (hideFromAI(ann, ctx.modeState)) continue;

    const snippet = safeSlice(fullText, ann.range.from, ann.range.to);
    // The ledger read is hoisted above the bucket branch so the user arm's
    // status gate can consult `edited` as a term of its own condition.
    const key = inboxLedgerKey(ctx.documentId, ann);
    const lastSurfacedEditedAt = surfaced.get(key);
    // Two names, and collapsing them into one is a bug in whichever direction
    // you collapse. `edited` is the WIRE claim — "you were shown this and the
    // user has changed it since" — so it needs a prior surfacing and is false on
    // a record with no ledger entry. `unaccountedEdit` is the GATE term and
    // treats a missing entry as `0`; see `hasUnaccountedEdit`.
    const edited = lastSurfacedEditedAt !== undefined && (ann.editedAt ?? 0) > lastSurfacedEditedAt;
    const unaccountedEdit = hasUnaccountedEdit(ann, lastSurfacedEditedAt);

    // #1619: `isClaudeFacing` is the audience half — a stored
    // `{comment, audience: "private"}` record is withheld from the channel and
    // must be withheld here too, and a user HIGHLIGHT (always private per
    // ADR-027) never enters either bucket. Before any `surfaced.set`, for the
    // same reason the Solo hold is.
    //
    // #1826: the status gate. Without it a resolved user comment re-entered
    // this bucket on every server restart — `surfacedIds` is module-level, so a
    // restart empties the ledger and every dismissed or accepted user comment
    // surfaced again as a fresh user action. The term enumerates the two end
    // states via `isSettledStatus` rather than testing `"pending"` directly:
    // `!== "dismissed"` would miss `accepted`, which `transitionPending`
    // reaches for a user comment (it refuses an accept only for a claude author
    // or a suggestion-bearing record), and a positive `=== "pending"` fails an
    // unrecognized stored status closed. See that predicate.
    //
    // This narrows the bucket against master, intentionally: a user comment
    // resolved BEFORE Claude's first poll used to be returned once, because the
    // old gate carried no status term at all. It is now filtered out, so the
    // observer's `annotation:created` push has no pull-path counterpart for
    // that record. Accepted — the push already fired with the content, and the
    // alternative is the restart storm above, where every previously resolved
    // comment re-enters the bucket as if it were new.
    //
    // `|| unaccountedEdit` is what stops this gate creating item 1's own defect
    // class in the edit path: the observer emits `annotation:edited` on any
    // `editedAt` advance with no status test, and Dismiss stays open to a
    // user's comment, so the status term ALONE would push an
    // edit-after-dismiss on the channel while `tandem_checkInbox` returned
    // nothing. The term is deliberately NOT the `edited` flag above it — that
    // one needs a prior ledger entry, which a comment resolved before it was
    // ever surfaced can never acquire here, making the suppression permanent
    // rather than restart-bounded (review round 1). Its residual and the reason
    // this is a duplicate rather than a loss are in `hasUnaccountedEdit`.
    if (
      ann.author === "user" &&
      ann.type === "comment" &&
      isClaudeFacing(ann) &&
      (!isSettledStatus(ann.status) || unaccountedEdit)
    ) {
      const channelKey = edited ? getAnnotationEditedChannelKey(ann.id, ann.editedAt ?? 0) : ann.id;

      // Disclose, never suppress. `wasChannelEmitted` means "handed to >=1 SSE
      // consumer and still buffered", NOT "delivered to a model" — an attached
      // consumer may be inert, and the server cannot observe what a host did
      // with a notification. Suppressing on it silently dropped the comment for
      // the whole server run; the ledger below stays the sole dedup, exactly as
      // the chat bucket already works. The flag is advisory in BOTH directions:
      // it can be true for an item no model saw, and absent for one that was
      // pushed (ids are untracked on buffer eviction). Never gate on it.
      // Cost: one duplicate per comment in channel-connected sessions.
      const item: InboxUserAction = {
        ...ann,
        textSnippet: snippet,
        documentId: ctx.documentId,
        ...(edited ? { edited: true } : {}),
        ...(ctx.wasChannelEmitted(channelKey) ? { alreadyPushed: true } : {}),
      };
      // Last, after every privacy and status gate, directly before the push
      // and the stamp (PR #2225 review). A refused item is neither: it stays
      // unsurfaced and is retried next poll, never marked delivered.
      const sent = ctx.admit("userActions", item);
      if (!sent) continue;
      userActions.push(sent);
      surfaced.set(key, ann.editedAt ?? 0);
    } else if (
      ann.author === "claude" &&
      isClaudeFacing(ann) &&
      ann.status !== "pending" &&
      // #1770: Claude's own resolves are not the user's decisions. This bucket is
      // documented as "the USER's accept/dismiss decisions", and before the stamp
      // a Claude dismiss was indistinguishable from one.
      ann.resolvedBy !== "claude" &&
      // The user's accept or dismiss on the local model's own annotation is
      // local-model activity, never handed to Claude (#1123 A2, decision 7).
      !isLocalModelRecord(ann)
    ) {
      const item: InboxUserResponse = { ...ann, textSnippet: snippet, documentId: ctx.documentId };
      const sent = ctx.admit("userResponses", item); // see the userActions arm
      if (!sent) continue;
      userResponses.push(sent);
      surfaced.set(key, ann.editedAt ?? 0);
    }
  }

  return { userActions, userResponses };
}

/**
 * WS-A2: collect NEW user replies for the checkInbox userReplies bucket — the
 * pull-release path for a reply that was held from the push channel in Solo.
 * The `tandem_checkInbox` handler calls this directly to build that bucket; it
 * is exported because it is the handler's, not because a test needed it.
 *
 * Routes through `channelVisibleReplies` so the ADR-027 private/note-thread gate
 * is enforced exactly as the getAnnotations read and the SSE observer do — this
 * bucket can't drift from them. Mirrors the annotation surfacer's discipline:
 * `hideFromAI` holds in Solo BEFORE the ledger write (poison-free release), and
 * `wasChannelEmitted` stamps `alreadyPushed` as a hint without ever suppressing.
 */
export function collectInboxUserReplies(
  allAnnotations: Annotation[],
  fullText: string,
  reconciled: ReconciledDoc,
  replySurfaced: ReplyLedger,
  ctx: InboxPollContext,
): InboxUserReply[] {
  const out: InboxUserReply[] = [];
  for (const ann of allAnnotations) {
    // A reply on the local model's own annotation is local-model activity,
    // never handed to Claude (#1123 A2, decision 7); a user reply on Claude's
    // own annotation always is, even where the local model also replied.
    if (isLocalModelRecord(ann)) continue;
    const visible = channelVisibleReplies(reconciled, ann);
    if (visible.length === 0) continue;
    const snippet = safeSlice(fullText, ann.range.from, ann.range.to);
    for (const reply of visible) {
      if (reply.author !== "user") continue; // Claude's own replies aren't inbox items
      if (hideFromAI(reply, ctx.modeState)) continue; // Solo hold — no ledger write
      if (replySurfaced.has(ledgerKey(ctx.documentId, reply.id))) continue; // already surfaced
      // Disclose, never suppress — see the annotation surfacer for the full
      // rationale. This branch was strictly worse than the comment one:
      // `replySurfaced` is a plain Set with no edit dimension, so a poisoned
      // entry had no `editedAt` escape hatch and the reply was lost for the
      // whole server run with certainty.
      const item: InboxUserReply = {
        id: reply.id,
        annotationId: ann.id,
        author: "user",
        text: reply.text,
        timestamp: reply.timestamp,
        textSnippet: snippet,
        documentId: ctx.documentId,
        ...(ctx.wasChannelEmitted(reply.id) ? { alreadyPushed: true } : {}),
      };
      // Last, directly before the push and the stamp — see the annotation
      // surfacer (PR #2225 review).
      const sent = ctx.admit("userReplies", item);
      if (!sent) continue;
      out.push(sent);
      replySurfaced.add(ledgerKey(ctx.documentId, reply.id));
    }
  }
  return out;
}
