/**
 * The decisions the MCP tool wrapper asks (`checkWrite`, `decideTake`, `takeDocument`, a write
 * claim's outcome) and the user's Release and Assign.
 *
 * Asked only by the MCP tool wrapper (`mcp/owned-op.ts`), inside the document's operation queue,
 * and by the ownership route (`mcp/routes/ownership.ts`), which is registered only while
 * ownership is on. The decisions are deliberately NOT wrapped in `total()`: a throw here must
 * reach `withErrorBoundary` as INTERNAL_ERROR rather than fall back to "allowed". No thrown
 * message and no log line here carries an owner id: an `http:` owner id is that transport's
 * bearer session id. Nothing in the user's controls is an AI surface: the AI effect of a change
 * (step 5's start-or-wake and the `ownership` frame) is refused downstream, by the supervisor
 * and by each frame writer (Critical Rule 9; ownership design §10.1, §11.5).
 *
 * One layer of `src/server/ownership/` (the list is in `types.ts`): it imports only layers
 * above it.
 */
import { ownershipEnabled } from "../ownership-flag.js";
import {
  DocOpCancelled,
  DocOpWaitExpired,
  docOpWaitLimitMs,
  runDocOp,
} from "../sessions/doc-op-queue.js";
import { setDocOwner } from "./changes.js";
import type {
  MessageControlOutcome,
  OwnershipControlAction,
  OwnershipControlOutcome,
  PendingClaim,
} from "./decision-types.js";
import { rejudge } from "./lifecycle.js";
import { applyMessageControl, liveEntry, moveCloseDerivedChat } from "./published.js";
import { canTakeNow, messageControl, recordByLabel } from "./records.js";
import { chatSide, logLimited } from "./seams.js";
import {
  CLAIM_NOT_APPLIED,
  OWNERSHIP_CONTROL_WAIT_MS,
  refusalFor,
  standingOf,
} from "./standing.js";
import { closeDerivedChat, defaultRuleOwner } from "./start-or-wake.js";
import {
  carriedOver,
  guardsTandem,
  handledKeysOrNone,
  isTandemPresent,
  ownerByDoc,
  ownerByMessage,
  pendingClaims,
  records,
} from "./state.js";
import {
  type OwnershipChangeCause,
  type OwnershipEntry,
  type OwnershipKind,
  type OwnershipRefusal,
  TANDEM_OWNER_ID,
} from "./types.js";

/**
 * The ownership check for a write (ownership design §4.2, §5.1): **the first
 * thing inside the queued operation**, synchronous. Refused when another
 * record holds the document or the caller lost it; otherwise allowed.
 * **It claims nothing** (PR 2a): `claim` is the kind an unowned document
 * would be claimed as — `default` for a present Tandem's Claude, `claimed`
 * for anyone else — and the caller applies it with `settleWriteClaim` once
 * the write's outcome is known. A Tandem's Claude that is not present never
 * claims (`not-present`).
 *
 * A caller with no record (a wiring fault, or a client whose record was
 * deleted while its call waited) may write to an unowned document but never
 * holds one (`claim: null`).
 *
 * The one thing it may write: an entry whose record is gone is cleared here
 * (`liveEntry`), as before.
 */
export function checkWrite(
  documentId: string,
  callerId: string,
): { ok: true; claim: OwnershipKind | null } | OwnershipRefusal {
  const standing = standingOf(documentId, callerId, liveEntry(documentId));
  if (!standing.ok) return standing;
  return { ok: true, claim: standing.holds ? null : standing.claim };
}

/**
 * The write behind `pending` kept its claim: make the caller the document's
 * owner, **if the claim still stands now**. Called inside the queued
 * operation, synchronously, before it returns, so the next operation in the
 * document's queue finds the claim in effect. Everything is decided again at
 * this moment, by the same rule as the check:
 *
 * - the document was not closed during the write (`onDocumentClosed` cancels
 *   the token, so a close followed by a reopen counts) and is open now
 *   (`stillOpen`, which the caller reads from the document registry). The
 *   second is kept beside the first on purpose: the cancellation holds only
 *   while every untrack goes through the tab-close point, and one registry
 *   read covers a later path that forgets it;
 * - it has no entry at all (an unqueued change that gave it an owner during
 *   the write stands);
 * - the caller's record still exists (a record that lapsed but still exists
 *   gets the entry, and `rejudge` arms its grace again; one that was deleted
 *   gets none), it holds no blocking loss for the document, and a Tandem's
 *   Claude caller is still present.
 *
 * **It never throws.** The write has already happened: a failure here must
 * not turn it into an error the client would retry. A claim that could not be
 * applied is logged and the document stays unowned. Returns whether the
 * caller now holds the document.
 */
export function settleWriteClaim(pending: PendingClaim, stillOpen: boolean): boolean {
  try {
    // Before the flag is read, so the token goes whatever happens next.
    const registered = pendingClaims.delete(pending);
    if (!ownershipEnabled() || !registered || !stillOpen) return false;
    const { documentId, callerId } = pending;
    const standing = standingOf(documentId, callerId, ownerByDoc.get(documentId));
    if (!standing.ok || standing.holds || standing.claim === null) return false;
    const kind = standing.claim;
    setDocOwner(documentId, { ownerId: callerId, kind }, "claim", callerId);
    const entry = ownerByDoc.get(documentId);
    if (entry?.ownerId !== callerId || entry.kind !== kind) {
      // `setDocOwner` is total and has logged why.
      logLimited("claim-not-applied", CLAIM_NOT_APPLIED);
      return false;
    }
    // A holder that is detached must have a grace running, or it would keep
    // the document until its transport is reaped.
    const record = records.get(callerId);
    if (record) rejudge(record);
    return true;
  } catch {
    logLimited("claim-not-applied", CLAIM_NOT_APPLIED);
    return false;
  }
}

/**
 * The take rule for `tandem_open` (ownership design §4.2), as a decision:
 * `next` is the kind the caller would hold, or null for "no change". An
 * `opened` or `assigned` document held by another record is refused, and that
 * is checked before the Tandem's Claude arm, so a not-present Tandem's Claude
 * cannot reload another record's document either.
 */
export function decideTake(
  documentId: string,
  callerId: string,
): { ok: true; next: OwnershipKind | null } | OwnershipRefusal {
  const entry = liveEntry(documentId);
  const isTandem = callerId === TANDEM_OWNER_ID;
  if (entry?.ownerId === callerId) {
    return { ok: true, next: entry.kind === "claimed" ? "opened" : null };
  }
  // The take guard (#2358 PR 3b-2b3b): a child record takes nothing from
  // Tandem's Claude, whatever the kind.
  if (
    entry &&
    (entry.kind === "opened" || entry.kind === "assigned" || guardsTandem(entry, callerId))
  ) {
    return refusalFor(documentId, callerId, entry) as OwnershipRefusal;
  }
  if (isTandem) return { ok: true, next: isTandemPresent() ? "default" : null };
  if (!records.has(callerId)) return { ok: true, next: null };
  return { ok: true, next: "opened" };
}

/**
 * Decide the take again and apply it, synchronously (ownership design §5.4).
 * Called once the document is open. A refusal here means another record took
 * the document while this open was reading the disk.
 */
export function takeDocument(
  documentId: string,
  callerId: string,
): { ok: true; took: boolean } | OwnershipRefusal {
  const decision = decideTake(documentId, callerId);
  if (!decision.ok) return decision;
  if (decision.next === null) return { ok: true, took: false };
  writeEntry(documentId, callerId, decision.next, "take");
  return { ok: true, took: true };
}

/**
 * Write a take's entry through `setDocOwner` and confirm it landed.
 * `setDocOwner` is total (it logs and swallows), so a failed write would
 * otherwise read as "taken". (A write's claim is applied by
 * `settleWriteClaim`, which must not throw.)
 */
function writeEntry(
  documentId: string,
  callerId: string,
  kind: OwnershipKind,
  cause: OwnershipChangeCause,
): OwnershipEntry {
  setDocOwner(documentId, { ownerId: callerId, kind }, cause, callerId);
  const entry = ownerByDoc.get(documentId);
  if (entry?.ownerId !== callerId || entry.kind !== kind) {
    throw new Error("the ownership entry for this document could not be written");
  }
  // A holder that is detached must have a grace running, or it would keep the
  // document until its transport is reaped.
  const record = records.get(callerId);
  if (record) rejudge(record);
  return entry;
}

/**
 * Release or Assign one open document (#2358 PR 5a; ownership design §4.2,
 * §10.1), at its turn in the document's queue, waiting at most
 * {@link OWNERSHIP_CONTROL_WAIT_MS}. The caller is the user, never a record,
 * so step 5 of {@link setDocOwner} treats the new owner as someone else's
 * choice: Tandem's Claude is started or woken for waiting work through the
 * forward, any other new owner (or none) gets the `ownership` frame.
 *
 * - **Release** applies the default rule ({@link defaultRuleOwner}) and
 *   records a blocking `released` loss on the record it leaves, which lasts
 *   while the document is unowned (ownership design §5.3). A no-op
 *   (`unchanged`) on an unowned document and where the default rule would
 *   leave the entry as it is (a `default` document while Tandem's Claude is
 *   present). An entry whose record is gone is cleared at the turn
 *   (`liveEntry`) and the default rule applied: `changed`. A Release of a
 *   document Tandem's Claude holds some other way,
 *   while it is present, falls back to `default` with the same holder:
 *   `changed`, but step 5 starts or wakes nothing and sends no frame, since
 *   the holder did not change (Bryan's pick "Skip the wake (Recommended)").
 * - **Assign** gives the document to the live record carrying `ownerLabel`
 *   as `assigned`, recording a blocking `assigned` loss on the record it
 *   leaves. `unknown-owner` when no live record carries the label,
 *   `owner-detached` when it cannot take a document now
 *   ({@link canTakeNow}). A no-op (`unchanged`) when that record already
 *   holds the document, whatever kind of hold it is (Bryan's pick "Do
 *   nothing", 2026-11-23): Assign never rewrites the holder's own kind.
 *
 * `isOpen` is the registry's answer (this module never imports the
 * registry), asked at the turn: a document closed while the control waited
 * is `not-open` and gets no entry. Every decision is made at the turn, never
 * before it, so two windows' controls are serialised and the second answers
 * from the first's result (story OWN-CTL-08).
 *
 * A control that changes the document also moves the unanswered messages
 * whose per-message owner came from this document's close (#2358 PR 5a-2;
 * ownership design §7.2, {@link moveCloseDerivedChat}); a no-op control
 * moves nothing.
 */
export async function controlDocumentOwner(
  documentId: string,
  action: OwnershipControlAction,
  ownerLabel: string | undefined,
  isOpen: () => boolean,
  signal?: AbortSignal,
): Promise<OwnershipControlOutcome> {
  if (!ownershipEnabled()) return "not-open";
  try {
    return await runDocOp(documentId, () => applyControl(documentId, action, ownerLabel, isOpen), {
      waitMs: Math.min(OWNERSHIP_CONTROL_WAIT_MS, docOpWaitLimitMs()),
      ...(signal !== undefined ? { signal } : {}),
    });
  } catch (err) {
    if (err instanceof DocOpWaitExpired) return "busy";
    if (err instanceof DocOpCancelled) return "cancelled";
    throw err;
  }
}

/** The control's decision and write, at the document's turn. Synchronous. */
function applyControl(
  documentId: string,
  action: OwnershipControlAction,
  ownerLabel: string | undefined,
  isOpen: () => boolean,
): OwnershipControlOutcome {
  if (!isOpen()) return "not-open";
  // `liveEntry` clears an entry whose record is gone (the stale backstop),
  // and that clearing is itself a change of owner. A Release then still
  // applies the default rule and answers `changed`, rather than leaving the
  // document unowned beside a present Tandem's Claude and saying nothing moved.
  const hadEntry = ownerByDoc.has(documentId);
  const entry = liveEntry(documentId);
  if (action === "release") {
    if (entry === undefined) {
      if (!hadEntry) return "unchanged";
      const fallback = defaultRuleOwner();
      // A change of owner, so the messages this document's close gave an
      // owner move with it, as on the live-entry path below (#2358 PR 5a-2).
      const movedFromStale = closeDerivedChat(documentId, fallback?.ownerId);
      if (fallback !== null) setDocOwner(documentId, fallback, "release");
      moveCloseDerivedChat(movedFromStale);
      return "changed";
    }
    const next = defaultRuleOwner();
    if (next !== null && next.ownerId === entry.ownerId && next.kind === entry.kind) {
      return "unchanged";
    }
    const moved = closeDerivedChat(documentId, next?.ownerId);
    setDocOwner(documentId, next, "release");
    const after = ownerByDoc.get(documentId);
    if (next === null ? after !== undefined : after?.ownerId !== next.ownerId) {
      throw new Error("the ownership entry for this document could not be written");
    }
    moveCloseDerivedChat(moved);
    return "changed";
  }
  const target = ownerLabel === undefined ? undefined : recordByLabel(ownerLabel);
  if (target === undefined) return "unknown-owner";
  if (!canTakeNow(target)) return "owner-detached";
  // Bryan's pick "Do nothing" (2026-11-23): Assign to the session that
  // already holds the document is a no-op whatever kind of hold it is.
  if (entry?.ownerId === target.ownerId) return "unchanged";
  const moved = closeDerivedChat(documentId, target.ownerId);
  setDocOwner(documentId, { ownerId: target.ownerId, kind: "assigned" }, "assign");
  const after = ownerByDoc.get(documentId);
  if (after?.ownerId !== target.ownerId || after.kind !== "assigned") {
    throw new Error("the ownership entry for this document could not be written");
  }
  moveCloseDerivedChat(moved);
  return "changed";
}

/**
 * Release or Assign one user chat message (#2358 PR 5a-2; ownership design
 * §10.1, §10.2, §6.5, §7.1). **A synchronous check-and-set, not a document
 * queue operation** (ownership design §10.1, and Bryan's "Chat replies always
 * get through": no chat decision waits behind a document's writes), so it
 * never answers `busy`: nothing is awaited between its check and its write.
 * The caller is the user, never a record.
 *
 * Which messages: the ones with no controlling badge (ownership design
 * §10.2): doc-less, on a closed document, or owned per message even on an
 * open document, and one a message loss has made claimable on an open
 * document. A message that follows an open document (owned by its holder,
 * or claimable with it) is `follows-document`.
 *
 * - **Release** drops the message's per-message owner, so the message
 *   follows ownership design §7.1's table again, and records a blocking
 *   `released` loss on that record, which the table then skips (Release
 *   always moves a message away from the record it was released from). A
 *   no-op (`unchanged`) when the message has no per-message owner.
 * - **Assign** makes the live record carrying `ownerLabel` the message's
 *   per-message owner, origin `assign`, **overwriting any owner it had**: the
 *   one exception to R3.3 (ADR-054's 5a-2 amendment). It records a blocking
 *   `assigned` loss on the record that held the message, if any. `unknown-owner`
 *   and `owner-detached` as for a document ({@link canTakeNow}). A no-op
 *   (`unchanged`) when that record already holds the message, per message or
 *   by §7.1's table (Bryan's pick "Do nothing", 2026-11-23, applied to messages).
 *
 * A change runs the chat handover first (ownership design §6.5: the entry
 * retired, the message unread, its acknowledgements superseded); if that
 * throws, this throws with nothing changed. Then step 5 for the message
 * ({@link wakeForMovedMessages}): Tandem's Claude, now its owner with the
 * message waiting, is started or woken through the forward; any other new
 * owner, or none, gets the `ownership` frame. A Release never leaves the
 * holder the same record, so Bryan's "Skip the wake (Recommended)" has no
 * case here. No change notice: `ownership.changed` reports documents only,
 * and ownership design §6.6 names none for a message.
 */
export function controlMessageOwner(
  key: string,
  action: OwnershipControlAction,
  ownerLabel: string | undefined,
): MessageControlOutcome {
  if (!ownershipEnabled()) return "unknown-message";
  const facts = chatSide.message(key);
  if (facts === undefined) return "unknown-message";
  if (facts.localPeriod) return "not-controllable";
  if (handledKeysOrNone().has(key)) return "answered";
  if (carriedOver.has(key)) return controlCarriedOver(key, action, ownerLabel);
  const control = messageControl(key, facts);
  if (control.heldBy === "document") return "follows-document";
  const holder = control.holder;
  if (action === "release") {
    if (control.perMessageOwner !== undefined) {
      applyMessageControl(key, undefined, { ownerId: control.perMessageOwner, cause: "released" });
      return "changed";
    }
    // A per-message owner whose record is gone (the stale backstop, as a
    // document's Release clears a stale entry): it holds nothing but would
    // block every later take (`setMessageOwner` is a check-and-set), so the
    // Release drops it, recording no loss (nobody held the message).
    if (ownerByMessage.has(key)) {
      applyMessageControl(key, undefined, undefined);
      return "changed";
    }
    return "unchanged";
  }
  const target = ownerLabel === undefined ? undefined : recordByLabel(ownerLabel);
  if (target === undefined) return "unknown-owner";
  if (!canTakeNow(target)) return "owner-detached";
  if (holder === target.ownerId) return "unchanged";
  applyMessageControl(
    key,
    target.ownerId,
    holder === undefined ? undefined : { ownerId: holder, cause: "assigned" },
  );
  return "changed";
}

/**
 * Release or Assign of a carried-over message (#2358 PR 5a-2; Bryan's pick
 * "Let Assign own them", 2026-11-23). A carried-over message (a row the
 * boot's restore brought back read and unhandled, the posts amendment's
 * R0.1) has no owner and is handed to nobody; any session may take it up.
 *
 * - **Release** is a no-op (`unchanged`): it has no owner to drop.
 * - **Assign** is the one way such a message gets an owner, an explicit,
 *   narrow exception to R0.1's "never given an owner". It **ends the
 *   message's carried-over status** in the same synchronous write that gives
 *   it its owner ({@link applyMessageControl}), so the two never overlap: a
 *   carried-over message still has no owner, everywhere. From then on it is an
 *   ordinary message owned per message, origin `assign`: the chat handover
 *   marks it unread, so its owner's next poll is handed it; every other
 *   session is refused naming the owner, as for any per-message owner; its
 *   owner's acknowledgement and final reply are judged as for any owned
 *   message; its owner's lapse re-owes it and it then follows §7.1's table.
 *   No message loss (nobody held it). It is not woken for: it was written
 *   before this server run, and only work written in this run waits (Bryan's
 *   "Written since boot", the restart row), so its owner picks it up at its
 *   next poll. `unknown-owner`, `owner-detached` as for any message; never
 *   `follows-document` (a carried-over message follows no document).
 */
function controlCarriedOver(
  key: string,
  action: OwnershipControlAction,
  ownerLabel: string | undefined,
): MessageControlOutcome {
  if (action === "release") return "unchanged";
  const target = ownerLabel === undefined ? undefined : recordByLabel(ownerLabel);
  if (target === undefined) return "unknown-owner";
  if (!canTakeNow(target)) return "owner-detached";
  applyMessageControl(key, target.ownerId, undefined, true);
  return "changed";
}
