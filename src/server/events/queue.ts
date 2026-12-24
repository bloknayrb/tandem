/**
 * Event queue that observes Y.Map changes and emits TandemEvents.
 *
 * Observers filter by transaction origin — MCP-origin writes are skipped so
 * Claude doesn't see its own actions echoed back, and file-sync-origin writes
 * are skipped so disk reloads don't fire spurious SSE events. Only
 * browser-originated changes generate channel events.
 */

import * as Y from "yjs";
import {
  CHANNEL_EVENT_BUFFER_AGE_MS,
  CHANNEL_EVENT_BUFFER_SIZE,
  CTRL_ROOM,
  MODE_RELEASE_WAKE_ID_PREFIX,
} from "../../shared/constants.js";
import { makeHeldInSoloStampObserver } from "../annotations/held-in-solo.js";
import { attachKeyIdentityObserver, reconcileAnnotationKeys } from "../annotations/key-identity.js";
import { queueSnapshot } from "../annotations/sync.js";
import {
  stripThreadFields,
  threadFieldsTrustedForDoc,
} from "../annotations/thread-answers-trust.js";
import { makeAnnotationWriteArbiter } from "../annotations/write-arbiter.js";
import {
  resetForTesting as dirtyResetForTesting,
  registerDirtyObserver,
} from "../documents/dirty.js";
import { installReviewChoiceSaver } from "../documents/review-choice.js";
import { aiRefusal } from "../license/ai-refusal.js";
import { installModeKnownObserver, installModeProvenanceObserver, readModeState } from "../mode.js";
import { inLocalPeriod, withheldForLocalPeriod } from "../models/local-period.js";
import { noteModeObserved } from "../sessions/ownership.js";
import { getOrCreateDocument } from "../yjs/provider.js";
import {
  deliveryRoundKeyOf,
  isUnansweredAsk,
  noteExternalConsumerAttached,
  noteExternalConsumersGone,
  type OwedDeliveryRounds,
  openOwedDeliveryRounds,
  type PendingDeliveryItem,
  recordWakeForward,
  resetDeliveryStateForTests,
} from "./delivery-state.js";
import {
  clearFileSyncContext,
  resetForTesting as fileSyncResetForTesting,
  getFileSyncContext,
  getFileSyncContextForDoc,
  reattachFileSyncObserver,
  setFileSyncContext,
} from "./file-sync-registry.js";
import { makeAnnotationsObserver } from "./observers/annotations.js";
import { makeAwarenessObserver } from "./observers/awareness.js";
import { makeCtrlChatObserver } from "./observers/ctrl-chat.js";
import { makeCtrlMetaObserver } from "./observers/ctrl-meta.js";
import { makeRepliesObserver } from "./observers/replies.js";
import { makeReplyClientUndo, resetReplyUndoForTests } from "./observers/reply-client-undo.js";
import type { BufferedSelection, TandemEvent } from "./types.js";
import { generateEventId } from "./types.js";

export { clearFileSyncContext, getFileSyncContext, setFileSyncContext };

type EventCallback = (event: TandemEvent) => void;

/** Whether a subscriber represents a consumer outside this process. */
export type SubscriberKind = "external" | "internal";

const docObservers = new Map<string, Array<() => void>>();

/** Per-document selection buffer. Selections are stored here instead of being pushed as events. They get attached to the next chat:message for the same document. */
const selectionBuffer = new Map<string, BufferedSelection>();

/**
 * O(1) dedup: ref-counted annotation/message IDs that have been pushed via channel.
 *
 * Invariant: `count(id) === |{e ∈ buffer : tracked(e) ∧ getTrackableId(e) === id}|`.
 * `trackedEvents` is what makes that hold — tracking is conditional on having a
 * subscriber, so eviction must be conditional on the same fact (see `pushEvent`).
 *
 * Keyed by the BARE id, process-wide. That matters because imported Word
 * annotation ids are deterministic across files: `importAnnotationId`
 * (file-io/docx-comments.ts) hashes only commentId + range + body text, by design,
 * so re-importing dedupes. The same Word comment living in two documents therefore
 * yields the same id in both, and promoting it in each ("Send to Claude") emits two
 * `annotation:created` events sharing that id. Consequence: `wasEmittedViaChannel`
 * can be true in document A because of a push that happened in document B — which
 * is why the ref count must be kept honest rather than treated as a per-item truth,
 * and why the inbox no longer asks THIS map (PR #2225 review): since #2187 a
 * default `tandem_checkInbox` returns that comment twice, once per document, and a
 * bare-id answer stamped `alreadyPushed` on the copy nothing had pushed. It asks
 * {@link emittedPayloadIdsByDocument} instead. This map and its lookup stay as they
 * were for any caller that wants the process-wide answer.
 */
const emittedPayloadIds = new Map<string, number>();

/**
 * The same ref count, keyed `${documentId}\u0000${id}` — only for events that
 * carry a `documentId`. Kept by the SAME two functions from the SAME key builder
 * ({@link trackingKeys}), so the buffer invariant above holds for both maps by
 * construction: an event that incremented one incremented the other, and its
 * eviction decrements both.
 */
const emittedPayloadIdsByDocument = new Map<string, number>();

/**
 * Which buffered events actually incremented `emittedPayloadIds`.
 *
 * A side-table marker, not a weak reference — `buffer` strongly holds every event
 * until eviction, and eviction removes the entry explicitly. It lives here rather
 * than as a field on `TandemEvent` because that type is the SSE wire shape; a
 * bookkeeping boolean would serialize out to consumers.
 *
 * `let`, not `const`: `resetForTesting` must be able to reassign it. Clearing
 * `emittedPayloadIds` while this retained stale entries would reintroduce the very
 * asymmetry the pair exists to prevent — a retained event re-pushed after a reset
 * would take the delete branch on eviction with a count of zero and drop a
 * legitimately tracked sibling's id. The two are one invariant; reset them together.
 */
let trackedEvents = new WeakSet<TandemEvent>();

/**
 * Events whose bound `forwardExternally` verdict was true at push — the Solo
 * gate AND the licence refusal (#1521) together, exactly as the fan-out applied
 * them to external subscribers. For an in-process subscriber that relays to an
 * external consumer LATER: the supervisor's gap watch is `"internal"` (so the
 * fan-out's external skip never applies to it), and it reads this rather than
 * re-deciding, so it owes the next spawn a wake for exactly what the child's
 * own external subscription would have received. (The local-model
 * collaborator is different on purpose: it needs `document:*` regardless, and
 * re-decides the licence per run.)
 */
let forwardedEvents = new WeakSet<TandemEvent>();

/**
 * Events withheld from every external consumer for the local period when they
 * were pushed (#1123 A2, R3.2): pushed while chat was answered by a local
 * model, or local-model activity, or local-period chat re-added. The verdict
 * is recorded per event at push and never re-decided, so a replay after the
 * switch back cannot yield one whatever `Last-Event-ID` is presented.
 */
let localPeriodWithheld = new WeakSet<TandemEvent>();

/** Did this event forward externally when it was pushed? See `forwardedEvents`. */
export function wasForwardedExternally(event: TandemEvent): boolean {
  return forwardedEvents.has(event);
}

const buffer: TandemEvent[] = [];
const subscribers = new Set<EventCallback>();

/**
 * Subscribers that represent something OUTSIDE this process — an SSE consumer
 * (channel shim or plugin monitor). A subset of `subscribers`.
 *
 * The distinction is load-bearing, not bookkeeping. `src/server/local-model/
 * collaborator.ts` subscribes to the same fan-out; with `BYO_MODELS_ENABLED` on
 * (since 0.32) an enabled collaborator holds
 * a permanent subscription with no external consumer attached. Counting it would
 * make `subscribers.size >= 1` always true, which (a) stamps every user comment
 * `alreadyPushed` on the strength of an in-process listener and (b) makes
 * `tandem doctor`'s "nothing is attached" branch unreachable — the exact false
 * signal both were written to remove. Anything answering "is push reaching
 * something outside this process?" must count THIS set.
 */
const externalSubscribers = new Set<EventCallback>();

/**
 * Revoke hooks for external subscribers (#1521): how a consumer is cut off when
 * an event arrives while Tandem is unlicensed. SSE supplies one (end the
 * response), the wake socket supplies one (close 4403). The launcher supervisor
 * supplies none on purpose: it stays subscribed and is merely skipped, so a
 * child still running at expiry is woken again after activation.
 *
 * Cleared alongside the subscriber by `unsubscribe` and `resetForTesting`.
 */
const revokeHooks = new Map<EventCallback, () => void>();

/** Options for an external subscription. */
export interface SubscribeOptions {
  /** Called once, after `unsubscribe`, when a refused event cuts this consumer off. */
  onRevoke?: () => void;
}

export function getAnnotationEditedChannelKey(annotationId: string, editedAt: number): string {
  return `edited:${annotationId}:${editedAt}`;
}

function getTrackableId(event: TandemEvent): string | undefined {
  switch (event.type) {
    case "annotation:created":
    case "annotation:accepted":
    case "annotation:dismissed":
      return event.payload.annotationId;
    case "annotation:edited":
      return getAnnotationEditedChannelKey(event.payload.annotationId, event.payload.editedAt);
    case "annotation:reply":
      return event.payload.replyId;
    case "chat:message":
      return event.payload.messageId;
    default:
      return undefined;
  }
}

/** The document-scoped tracking key. NUL-separated, so no id can forge another document's key. */
function documentScopedPayloadKey(documentId: string, payloadId: string): string {
  return `${documentId}\u0000${payloadId}`;
}

/**
 * Every (map, key) pair an event is tracked under: the bare id always, and the
 * document-scoped key when the event names its document. The ONE key builder
 * `trackPayloadId` and `untrackPayloadId` share — two builders could disagree
 * and leave one map's count drifting from the buffer.
 */
function trackingKeys(event: TandemEvent): Array<[Map<string, number>, string]> {
  const id = getTrackableId(event);
  if (!id) return [];
  const keys: Array<[Map<string, number>, string]> = [[emittedPayloadIds, id]];
  if (event.documentId) {
    keys.push([emittedPayloadIdsByDocument, documentScopedPayloadKey(event.documentId, id)]);
  }
  return keys;
}

/** Returns whether this event actually carried a trackable id and was recorded. */
function trackPayloadId(event: TandemEvent): boolean {
  const keys = trackingKeys(event);
  for (const [map, key] of keys) map.set(key, (map.get(key) ?? 0) + 1);
  return keys.length > 0;
}

/**
 * The inbox item an unanswered-ask forward is waiting on, for the delivery
 * round's item-scoped hold (PR #2225 review) — or undefined when the forward
 * names no such item. Only `annotation:*` events that carry a `documentId` name
 * one: a `chat:message` also carries a `documentId`, but the inbox reads chat
 * from CTRL_ROOM whatever document it names, so an unreadable document must not
 * hold a chat's round open; and the Solo release wake names no document.
 *
 * That is the one global round's rule, which holds while ownership is off. With
 * ownership on (#2358, the delivery-rounds PR) rounds are keyed instead
 * (`deliveryRoundKeyOf`): a `chat:message` opens the round of its message, by
 * its chat-map key, whatever document it names, so a document's round never
 * holds a chat's; this item is then unused.
 */
function pendingDeliveryItem(event: TandemEvent): PendingDeliveryItem | undefined {
  if (!event.documentId) return undefined;
  switch (event.type) {
    case "annotation:created":
    case "annotation:edited":
      return { documentId: event.documentId, itemId: event.payload.annotationId };
    case "annotation:reply":
      return { documentId: event.documentId, itemId: event.payload.replyId };
    default:
      return undefined;
  }
}

/**
 * WS-A2 Phase 7: may this event go to an EXTERNAL consumer right now?
 *
 * `isUserPrivacyHeld` below drops the user's own annotation/reply CONTENT before
 * it is ever buffered. This predicate covers what that one deliberately does not:
 * accept/dismiss status flips, Claude-authored replies, and `document:*`
 * lifecycle. Those carry no content the AI cannot already pull on demand (Solo
 * does not gate document reads), but they carry TIMING — they tell an idle
 * session "the user is doing things right now, go look", which is precisely what
 * Solo promises not to do.
 *
 * Before this gate, suppression lived only in the CONSUMER
 * (`shared/sse-consumer.ts`), i.e. client-side, with a 2s stale mode cache that
 * fails open on cold start — so any process that opened `/api/events` (a loopback
 * `curl`, a third-party bridge, a version-pinned monitor) received the full
 * stream in Solo. The server vouched for nothing; now it does.
 *
 * The consumer gate is deliberately KEPT alongside this one, and is not
 * redundant: consumers are version-pinned separately from the server (see that
 * gate's comment), so a new monitor can run against an older server that lacks
 * this function entirely. Against a current server it catches nothing extra —
 * but it is not inert, because its mode cache is stale-preserving and keeps
 * dropping after a Solo→Tandem release until a successful refresh lands.
 *
 * Deliberately NOT applied before `buffer.push`: keeping the buffer's contents
 * unchanged means `replaySince`'s unknown-id fallback (which returns the ENTIRE
 * buffer, on a client-controlled header) cannot hand out anything it could not
 * hand out before. The gate is applied at the two delivery points instead.
 *
 * Tests for `=== "tandem"`, NOT `!== "solo"`: `readModeState()` is three-valued
 * and "indeterminate" (the CTRL_ROOM mode key absent — session lost or corrupt
 * on restart, or simply before the client's first ctrl broadcast lands) must
 * fail CLOSED, exactly as the pull surfaces do in `mode.ts#hideFromAI`. The
 * whole point of the indeterminate state is "we may have been in Solo and no
 * longer know", so the deliver-everything branch is the one branch it must
 * never take.
 *
 * Read LIVE, per delivery — never stamped at push time. That is also why
 * fail-closed is safe here: since #1769 the release route VERIFIES the room
 * reads "tandem" (409 otherwise) and does so in the same synchronous frame as
 * `emitModeReleaseWake` — no `await` between them — so mode reads `"tandem"`,
 * not indeterminate, at the moment the wake is delivered.
 *
 * Exported for the launcher's gap watch (#2181): an `"internal"` subscriber
 * that must owe a wake for exactly the events an external one would receive.
 */
export function shouldForwardExternally(event: TandemEvent): boolean {
  // Chat is the always-delivered channel in both directions, and it is also the
  // in-process collaborator's wake trigger. Never gate it.
  if (event.type === "chat:message") return true;
  return readModeState() === "tandem";
}

/**
 * WS-A2: is this event the user's own annotation/reply CONTENT — the thing the
 * AI must not see in Solo? The three event types below are, by their observers'
 * own guards, only ever emitted for `author:"user"` (annotations.ts gates
 * created/edited on `author === "user"`; replies.ts gates on `reply.author ===
 * "user"`). The `replyAuthor` re-check is defensive, not load-bearing.
 *
 * Deliberately NARROW: accept/dismiss (status flips on Claude's OWN annotations)
 * and `document:*` lifecycle are NOT held here — they must still reach the
 * in-process collaborator, which consumes `document:*` to abort in-flight runs.
 * External consumers do not receive them in Solo either, but that is enforced
 * one layer out by `shouldForwardExternally` above. The two are different holds,
 * not redundant ones: held HERE means never buffered at all; held THERE means
 * buffered but not forwarded off this machine. Keeping this one narrow is what
 * lets the collaborator keep working while the external stream stays quiet.
 */
function isUserPrivacyHeld(event: TandemEvent): boolean {
  switch (event.type) {
    case "annotation:created":
    case "annotation:edited":
      return true;
    case "annotation:reply":
      return event.payload.replyAuthor === "user";
    default:
      return false;
  }
}

function untrackPayloadId(event: TandemEvent): void {
  for (const [map, key] of trackingKeys(event)) {
    const count = map.get(key) ?? 0;
    if (count <= 1) map.delete(key);
    else map.set(key, count - 1);
  }
}

function pushEvent(event: TandemEvent): void {
  // WS-A2 privacy hold: unless mode reads Tandem, drop the user's own
  // annotation/reply content BEFORE buffering, tracking, or fan-out — it reaches
  // neither the SSE forwarder nor the local-model collaborator. Skipping the
  // track also keeps the released item free of a stale `alreadyPushed` hint on
  // the first post-release poll.
  //
  // `!== "tandem"`, not `=== "solo"`: "indeterminate" (mode key absent — session
  // lost/corrupt on restart, or before the client's first ctrl broadcast) fails
  // CLOSED here. That is strictly STRICTER than `mode.ts#hideFromAI`, which in
  // indeterminate withholds only records carrying the persisted `heldInSolo`
  // marker. Since #1769 the server-side stamp
  // (`annotations/held-in-solo.ts`) marks a user comment created or edited
  // whenever mode does not read Tandem, so a NEW record authored during
  // indeterminate now carries the marker and is withheld on pull as well; the
  // asymmetry survives only for records predating that stamp. Over-withholding costs
  // nothing here because only the NOTIFICATION is forgone (see below), whereas
  // over-delivering would push content the pull path is busy withholding.
  // Restarting mid-Solo is precisely the state this hold exists for.
  //
  // Dropping rather than deferring is safe because release is pull-driven —
  // `checkInbox` re-surfaces these records once live mode reads Tandem (see
  // mode.ts); only the push NOTIFICATION is forgone.
  if (isUserPrivacyHeld(event) && readModeState() !== "tandem") return;

  buffer.push(event);

  // Licence admission (#1521), decided ONCE per event and folded into
  // `forwardExternally` so every consumer of that binding — payload tracking
  // (`alreadyPushed`), the unanswered-ask wake clock, and delivery — sees it. A
  // refused event is never recorded as pushed. It IS still buffered: a consumer
  // that reconnects after activation replays it (an accepted residual — it is
  // the user's own chat reaching their now-licensed Claude).
  const licenceRefused = aiRefusal() !== null;

  // Bound ONCE and reused, rather than re-read per site: `pushEvent` is
  // synchronous so two reads cannot currently disagree, but binding it is the
  // difference between correct and correct-by-accident. It sits HERE, above the
  // tracking, because tracking is one of its consumers (#1823 item 7).
  //
  // The local period (#1123 A2, R3.1, R3.2a) joins the bound decision as a
  // separate term AFTER the licence's, so payload tracking, `alreadyPushed`,
  // the rounds and the gap and standby watches (which read this verdict) all
  // see it. It never replaces or reorders the licence decision: a refused
  // event is still refused, and still revokes, as on master. Internal
  // subscribers — the local-model collaborator among them — still receive.
  const localWithheld = withheldForLocalPeriod(event);
  if (localWithheld) localPeriodWithheld.add(event);
  const forwardExternally = !licenceRefused && shouldForwardExternally(event) && !localWithheld;
  if (forwardExternally) forwardedEvents.add(event);

  // Track only when the fan-out below is non-empty AND this event actually
  // forwards externally. The forward term is #1823 item 7: tracking used to run
  // BEFORE the forward decision was bound, so in SOLO with an external consumer
  // attached, the events `isUserPrivacyHeld` does not drop — `annotation:accepted`,
  // `annotation:dismissed`, a Claude-authored `annotation:reply` — were tracked
  // even though the loop below skips every external subscriber. That made
  // `wasEmittedViaChannel` answer true and `tandem_checkInbox` stamp
  // `alreadyPushed: true` on an item nothing outside this process ever received.
  // `chat:message` forwards unconditionally, so it is unaffected.
  //
  // "Pushed to nobody" is a fact
  // the server CAN establish, and asserting otherwise made `alreadyPushed` false
  // on every comment in the default install (no channel shim, no monitor, no SSE
  // consumer). What stays unknowable is whether an ATTACHED consumer's host did
  // anything with the notification — an inert channel shim accepts and discards.
  // So this narrows the lie, it does not eliminate it: `wasEmittedViaChannel` is
  // "handed to >=1 subscribed consumer", never "a model saw it". Nothing may
  // suppress on it.
  //
  // Record WHICH events were tracked. Eviction below must decrement only for those:
  // the gate above makes tracking conditional, so an unconditional untrack lets an
  // untracked event's eviction delete a tracked sibling's entry whenever the two
  // share a trackable id (see the `emittedPayloadIds` docblock — reachable today
  // via the same imported Word comment promoted in two documents).
  // Only mark events that actually recorded an id — `document:*` and friends have
  // no trackable id, so adding them would put entries in a set whose name promises
  // otherwise and send every one of them through an untrack call that early-returns.
  // EXTERNAL subscribers only. An in-process listener receiving the event says
  // nothing about whether it left this machine, and `alreadyPushed` exists to hint
  // that a model may already have seen it.
  if (forwardExternally && externalSubscribers.size > 0 && trackPayloadId(event)) {
    trackedEvents.add(event);
  }

  while (buffer.length > CHANNEL_EVENT_BUFFER_SIZE) {
    const evicted = buffer.shift();
    if (evicted && trackedEvents.delete(evicted)) untrackPayloadId(evicted);
  }

  const now = Date.now();
  while (buffer.length > 0 && now - buffer[0].timestamp > CHANNEL_EVENT_BUFFER_AGE_MS) {
    const evicted = buffer.shift();
    if (evicted && trackedEvents.delete(evicted)) untrackPayloadId(evicted);
  }

  // The delivery-state join's push half. Each conjunct is load-bearing and none
  // is redundant with the tracking above:
  //
  //  - `forwardExternally` — a Solo-held event reaches no external consumer, so
  //    recording it would start a wait clock for something never handed out.
  //    UNREACHABLE-FALSE today, and kept deliberately: `isUnansweredAsk`'s set
  //    is `{annotation:created, annotation:edited, annotation:reply(user)}` —
  //    exactly `isUserPrivacyHeld`'s set, which the early return above already
  //    dropped unless mode is "tandem" — plus `chat:message`, which
  //    `shouldForwardExternally` passes unconditionally. So nothing can reach
  //    here with this conjunct false. It stays as defense in depth because the
  //    two predicates are independently editable and the day `isUnansweredAsk`
  //    widens (a `document:*` type, an accept/dismiss flip) is the day this
  //    becomes load-bearing with nothing to announce the change. No test can
  //    cover it; that is the point, and saying so beats a test that pretends to.
  //  - a non-empty external set — with nothing attached, "no poll followed"
  //    means nobody was listening, not that Claude is ignoring the user. That
  //    case is `subscribers === 0`'s to report, and it is the sound negative;
  //    claiming it here would turn a true "nothing is attached" into a false
  //    "your message was delivered and sat unread".
  //  - `isUnansweredAsk` — NOT `isWakeWorthy`. Narrower on both ends: it drops
  //    `document:*` tab churn, and it drops the accept/dismiss status flips,
  //    which are the user acknowledging Claude's work rather than asking for
  //    anything. See that predicate's docblock for why the two must stay apart.
  //
  // This runs BEFORE the fan-out loop, so it records "handed to the fan-out",
  // not "written to a consumer" — the supervisor's `sendTurn` can still return
  // false on an unwritable stdin. `noteExternalConsumersGone` in `unsubscribe`
  // is what stops that becoming a permanent lie.
  if (forwardExternally && externalSubscribers.size > 0 && isUnansweredAsk(event)) {
    // Keyed rounds (#2358, the delivery-rounds PR, R1): the round's key is
    // decided here and passed beside the event, never on it. Undefined while
    // rounds are not keyed, which `recordWakeForward` then ignores.
    recordWakeForward(now, pendingDeliveryItem(event), deliveryRoundKeyOf(event));
  }

  // Revoke after a refused event, BEFORE the fan-out and never inside it:
  // snapshot first, because `unsubscribe` mutates the sets the loop below
  // iterates. `unsubscribe` (not a raw delete) so `noteExternalConsumersGone`
  // still fires. A consumer's own cleanup calling `unsubscribe` again from
  // inside `onRevoke` is a harmless no-op.
  if (licenceRefused && revokeHooks.size > 0) {
    for (const [cb, onRevoke] of [...revokeHooks]) {
      unsubscribe(cb);
      try {
        onRevoke();
      } catch (err) {
        console.error("[EventQueue] Subscriber revoke hook threw:", err);
      }
    }
  }

  for (const cb of subscribers) {
    // In-process subscribers (the local-model collaborator) are NOT gated: they
    // rely on `document:closed` / `document:switched` to abort in-flight runs,
    // and they never leave this machine. Only external consumers are held.
    if (!forwardExternally && externalSubscribers.has(cb)) continue;
    try {
      cb(event);
    } catch (err) {
      console.error("[EventQueue] Subscriber threw during event dispatch:", err);
    }
  }
}

/**
 * Test-only seam onto `pushEvent`.
 *
 * Most queue tests drive real Y.Map observers, which is the right default. This
 * seam is for the cases an observer cannot stage cheaply — a hand-built event of
 * an exact shape fed straight into the gates. (`document:*` events are derived
 * from the CTRL_ROOM `documentMeta` observer like everything else; until #2069
 * that observer never fired in production, which is why this comment once said
 * they were pushed directly.)
 */
export function _pushEventForTests(event: TandemEvent): void {
  pushEvent(event);
}

// --- Public API ---

/**
 * How many EXTERNAL consumers are attached to the event fan-out. Diagnostics only.
 *
 * `0` is a sound negative — nothing outside this process is listening, so push
 * cannot possibly be reaching a model. Any positive value is NOT the converse: an
 * attached channel shim whose host never negotiated the channel accepts every
 * event and discards it, and the server cannot tell that apart from a live one.
 * Never drive a "push is working" indicator on this.
 *
 * In-process subscribers are deliberately excluded — see `externalSubscribers`.
 */
export function getSubscriberCount(): number {
  return externalSubscribers.size;
}

/**
 * Open the delivery rounds of work ownership owed again and woke someone for,
 * or of a reopened document with items owed (#2358 PR 3b-2b5; handover gap
 * (d), the reopen round). Here rather than in `delivery-state.ts` because the
 * round is marked abandoned when no external consumer is attached, and this
 * module holds that count. Reached only through ownership's
 * `setDeliveryRoundOpener` seam (`index.ts`), which a flag-on ownership change
 * calls; `openOwedDeliveryRounds` does nothing while rounds are not keyed.
 */
export function openRoundsForOwedWork(owed: OwedDeliveryRounds): void {
  openOwedDeliveryRounds(owed, externalSubscribers.size === 0);
}

/**
 * `kind` is REQUIRED — deliberately not defaulted. It now decides two different
 * things that want OPPOSITE defaults:
 *
 *  1. Diagnostics (`getSubscriberCount`, `alreadyPushed`): a forgotten flag is
 *     safest as `"internal"` — under-counting produces a false negative rather
 *     than a false claim of delivery.
 *  2. Privacy (WS-A2 Phase 7): the Solo fan-out gate skips a callback only via
 *     `externalSubscribers.has(cb)`, so a forgotten flag is safest as
 *     `"external"` — an SSE-shaped consumer silently classified in-process would
 *     receive the full Solo stream.
 *
 * There is no default that is right for both, so there is no default. Callers
 * state which they are.
 *
 * @param kind `"external"` for a real consumer outside this process (SSE);
 *   `"internal"` for an in-process listener that must not count as push reach
 *   and must keep receiving `document:*` in Solo (the local-model collaborator).
 */
export function subscribe(
  cb: EventCallback,
  kind: SubscriberKind,
  opts: SubscribeOptions = {},
): void {
  subscribers.add(cb);
  if (kind !== "external") return;
  const wasEmpty = externalSubscribers.size === 0;
  externalSubscribers.add(cb);
  if (opts.onRevoke) revokeHooks.set(cb, opts.onRevoke);
  // Symmetric with `unsubscribe`'s detach hook, and required for the same
  // reason: the abandoned latch is otherwise one-directional, so a crash-restart
  // or an SSE reconnect would leave `state: "consumer-detached"` standing beside
  // `subscribers: 1` — the mirror image of the contradiction the detach hook
  // fixes. Fires on the transition to non-zero only, not per subscriber.
  if (wasEmpty) noteExternalConsumerAttached();
}

export function unsubscribe(cb: EventCallback): void {
  subscribers.delete(cb);
  externalSubscribers.delete(cb);
  revokeHooks.delete(cb);
  // The delivery join's push-half conjunct ("something was attached") is checked
  // at push time and would otherwise never be checked again. A shim whose host
  // exits, or a launcher child that crashes, would leave an outstanding forward
  // pending forever — and `/health` would report `subscribers: 0` next to
  // `state: "awaiting-poll"` with `waitingMs` climbing for days.
  if (externalSubscribers.size === 0) noteExternalConsumersGone();
}

/**
 * Replay buffered events since a given event ID (for SSE reconnection).
 *
 * The Solo filter here is MANDATORY, not symmetry with the fan-out gate. This is
 * the higher-risk branch: when `lastEventId` is not found the fallback returns
 * the ENTIRE buffer, and `lastEventId` comes from a client-controlled
 * `Last-Event-ID` header. Without the filter, any consumer reconnecting with a
 * stale or fabricated id would receive the whole Solo span in one shot.
 *
 * Only `sse.ts` calls this, and it is the external delivery path, so filtering
 * inside the function is complete.
 */
export function replaySince(lastEventId: string): TandemEvent[] {
  // While chat is answered by a local model, a replay yields nothing at all
  // (#1123 A2, R3.2): the inbox alone delivers what the local period leaves
  // owed, from live records, once it ends.
  if (inLocalPeriod()) return [];
  const idx = buffer.findIndex((e) => e.id === lastEventId);
  const slice = idx === -1 ? [...buffer] : buffer.slice(idx + 1);
  return slice.filter(
    (e) => !localPeriodWithheld.has(e) && shouldForwardExternally(e) && !heldLifecycleEvent(e),
  );
}

/**
 * A `document:*` event that did NOT forward when it was pushed (#2069) — Solo,
 * indeterminate mode, or a licence refusal at the time. `replaySince` filters
 * by the mode NOW, so without this a consumer reconnecting after a switch to
 * Tandem would receive the whole Solo span's tab churn, file names included.
 * Lifecycle events are informational, so withholding a stale one costs nothing;
 * annotation and chat events keep their existing replay rule.
 */
function heldLifecycleEvent(event: TandemEvent): boolean {
  return event.type.startsWith("document:") && !forwardedEvents.has(event);
}

/**
 * O(1) check that an id was handed to at least one subscribed consumer and is
 * still in the channel buffer. NOT a delivery signal and NOT a dedup gate: an
 * attached consumer may be inert (a channel shim whose host never negotiated the
 * channel accepts and discards), and the id is untracked on buffer eviction, so
 * absence is not evidence the item was never pushed. `checkInbox` uses it to stamp
 * an advisory `alreadyPushed` hint only — nothing may suppress on it.
 *
 * "Subscribed consumer" is deliberately not "SSE consumer": `subscribe` is also
 * how the in-process local-model collaborator attaches (local-model/collaborator.ts;
 * BYO_MODELS_ENABLED is on since 0.32). An enabled collaborator holds a permanent subscription with no external consumer attached,
 * and `pushEvent`'s gate above would stamp every comment if it counted
 * `subscribers.size` — so it counts external subscribers only.
 *
 * Counting the right SUBSCRIBERS is only half of it: the event must also have
 * been forwarded (#1823 item 7). In SOLO the fan-out skips every external
 * subscriber, and the events `isUserPrivacyHeld` does not drop —
 * `annotation:accepted`, `annotation:dismissed`, a Claude-authored
 * `annotation:reply` — still reach the tracking line with a consumer attached.
 * Tracking them there made this answer true for something no external consumer
 * received, so `pushEvent`'s gate carries `forwardExternally` as a conjunct.
 * `chat:message` forwards unconditionally and is unaffected.
 */
export function wasEmittedViaChannel(payloadId: string): boolean {
  return emittedPayloadIds.has(payloadId);
}

/**
 * {@link wasEmittedViaChannel}, scoped to one document (PR #2225 review): true
 * only for an event that named `documentId`. The same advisory contract in both
 * directions. A separate name rather than an optional parameter, so a bare
 * `wasEmittedViaChannel` reference handed to a `(payloadId) => boolean` slot
 * cannot silently answer for the wrong document.
 */
export function wasEmittedViaChannelInDocument(payloadId: string, documentId: string): boolean {
  return emittedPayloadIdsByDocument.has(documentScopedPayloadKey(documentId, payloadId));
}

/** Content of the WS-A2 Solo→Tandem release wake — a nudge to pull the inbox. */
const MODE_RELEASE_WAKE_CONTENT =
  "Solo mode ended. Call tandem_checkInbox to see the comments and replies the user made while in Solo.";

/**
 * WS-A2: emit ONE synthetic wake so a version-pinned push monitor pulls the
 * inbox after a Solo→Tandem release. Modeled as `annotation:created` (a
 * VALID_EVENT_TYPES member so pinned monitors parse it) with a `wake_…`
 * annotationId in a DISJOINT namespace from real annotation ids — so
 * `trackPayloadId` records only the synthetic id and can't collide with a real
 * held item (which would mis-stamp its `alreadyPushed` hint on the first
 * post-release poll). Mode MUST already read Tandem when this is called — the
 * release route verifies exactly that before reaching here (#1769); otherwise
 * the pushEvent Solo-hold would drop this `annotation:created`.
 */
export function emitModeReleaseWake(): void {
  pushEvent({
    id: generateEventId(),
    type: "annotation:created",
    timestamp: Date.now(),
    payload: {
      annotationId: `${MODE_RELEASE_WAKE_ID_PREFIX}${generateEventId()}`,
      annotationType: "comment",
      content: MODE_RELEASE_WAKE_CONTENT,
      textSnippet: "",
    },
  });
}

/**
 * Content of the switch-back wake (#1123 A2, R5.2): chat in Tandem is answered
 * by Claude again. No user text, model name or count; not "Solo mode ended".
 */
export const ANSWERER_RETURN_WAKE_CONTENT =
  "Chat in Tandem is answered by Claude again. Call tandem_checkInbox to see whether anything is waiting.";

/**
 * The one wake at the user's switch back to Claude (#1123 A2, R5.2). Shaped
 * like the Solo release wake — an `annotation:created` with a `wake_` id, the
 * only non-chat shape `isWakeWorthy` accepts — and pushed through the normal
 * path, so the Solo and licence holds apply exactly as to any push: in Solo,
 * or with the mode indeterminate, `isUserPrivacyHeld` drops it (owed items
 * then wait for Claude's next poll or the next event). It opens a delivery
 * round like the Solo release wake does, closed by any poll. Never
 * start-worthy (`isStartWorthy` takes chat and user replies only).
 */
export function emitAnswererReturnWake(): void {
  pushEvent({
    id: generateEventId(),
    type: "annotation:created",
    timestamp: Date.now(),
    payload: {
      annotationId: `${MODE_RELEASE_WAKE_ID_PREFIX}${generateEventId()}`,
      annotationType: "comment",
      content: ANSWERER_RETURN_WAKE_CONTENT,
      textSnippet: "",
    },
  });
}

/**
 * Drop every buffered selection (#1123 A2, at the switch back to Claude).
 * Whatever is buffered then was made while a local model answered chat, or is
 * held anyway; a dwell timer still pending fires with the selection whose
 * stamp the switch back recorded, so it stays held too.
 */
export function clearBufferedSelections(): void {
  selectionBuffer.clear();
}

/** Read the buffered selection for a document. For tests and checkInbox. */
export function getBufferedSelection(docName: string): BufferedSelection | undefined {
  return selectionBuffer.get(docName);
}

// --- Y.Map observer attachment ---

/**
 * Attach observers to a document's Y.Maps. Call after doc swap in onLoadDocument.
 * Upload/scratchpad documents (opts.uploadDoc) get only the awareness observer
 * (selection buffering) — annotation and reply events are suppressed so
 * ephemeral scratch notes don't flood Claude's channel.
 */
export function attachObservers(
  docName: string,
  doc: Y.Doc,
  opts?: { uploadDoc?: boolean; deferKeyScan?: boolean },
): void {
  detachObservers(docName);

  const cleanups: Array<() => void> = [];

  // #2360 (ownership on): undo a client connection's change to the replies map.
  // Every document, upload and scratchpad included, re-run after the
  // Hocuspocus swap; and FIRST, so the undo runs before the replies observer
  // derives anything from the same event (Yjs calls a map's listeners in
  // registration order). Pending update data is not dropped in document rooms
  // (Bryan, 2026-11-26; `docs/security.md` #2576 holds what that leaves).
  cleanups.push(makeReplyClientUndo(doc));
  // The load sweep (`thread-answers-trust.ts`), at room creation: a document
  // whose store this process does not trust loses any `answers`/`inProgress`
  // its rows carry. On a swap it runs from `reattachObservers`, after the
  // file-sync rebind, so a strip persists.
  if (!opts?.deferKeyScan) sweepUntrustedThreadFields(doc);

  if (!opts?.uploadDoc) {
    cleanups.push(
      makeAnnotationsObserver({ docName, doc, pushEvent }),
      makeRepliesObserver({ docName, doc, pushEvent }),
    );
  }

  // An annotation's identity is its map key: repair a record that arrives
  // under a key differing from its stored id, and quarantine the replies filed
  // under the stale id. Every origin but `internal`, including `null` (a
  // session restore). The attach-time scan is deferred on a swap so it runs
  // after the file-sync context is rebound and can persist (`reattachObservers`).
  cleanups.push(attachKeyIdentityObserver(doc, { scan: !opts?.deferKeyScan }));

  // #1769: stamp `heldInSolo` server-side on user comments created/edited while
  // the room does not read Tandem. Attached for every doc (upload/scratchpad
  // included — the marker is a privacy substrate, not a channel event), and
  // re-run by `reattachObservers` after the Hocuspocus doc swap.
  cleanups.push(makeHeldInSoloStampObserver({ docName, doc }));

  // #1920: the server arbitrates two writes to one annotation made without
  // seeing each other, which Yjs alone resolves by clientID. Every doc, and
  // re-run after the Hocuspocus doc swap like the observers above.
  cleanups.push(makeAnnotationWriteArbiter({ docName, doc }));

  // Selections are buffered per-document and attached to the next chat:message,
  // rather than firing as standalone events (#188).
  cleanups.push(makeAwarenessObserver({ docName, doc, selectionBuffer }));

  // Track body-content edits so autosave only writes dirty docs (#851). This
  // observes the ProseMirror XmlFragment directly, so it survives the
  // Hocuspocus Y.Doc swap (this function is re-run via reattachObservers).
  registerDirtyObserver(docName, doc);

  docObservers.set(docName, cleanups);
  console.error("[EventQueue] Attached observers for document: %s", docName);
}

/** Detach all observers for a document. Safe to call even if none are attached. */
export function detachObservers(docName: string): void {
  const cleanups = docObservers.get(docName);
  if (cleanups) {
    for (const cleanup of cleanups) cleanup();
    docObservers.delete(docName);
    console.error("[EventQueue] Detached observers for document: %s", docName);
  }
}

/** Reattach observers after Hocuspocus replaces a Y.Doc instance. */
export function reattachObservers(
  docName: string,
  newDoc: Y.Doc,
  opts?: { uploadDoc?: boolean },
): void {
  attachObservers(docName, newDoc, { ...opts, deferKeyScan: true });
  reattachFileSyncObserver(docName, newDoc);
  // After the rebind, so a repair finds the new file-sync context and persists.
  reconcileAnnotationKeys(newDoc);
  // #2360: the load sweep, after the rebind for the same reason.
  sweepUntrustedThreadFields(newDoc);
}

/**
 * #2360's load sweep at attach (`annotations/thread-answers-trust.ts`): unless
 * this process trusts the document's store (ownership on, and its load found
 * the marker or stripped), strip `answers` and `inProgress` from every reply
 * row, and persist the strip. Opens no transaction when no row carries either,
 * which is every row while ownership is off.
 */
function sweepUntrustedThreadFields(doc: Y.Doc): void {
  const ctx = getFileSyncContextForDoc(doc);
  if (threadFieldsTrustedForDoc(doc, ctx?.docHash)) return;
  if (stripThreadFields(doc) > 0 && ctx) queueSnapshot(ctx);
}

// --- CTRL_ROOM observers (chat + document meta) ---

let ctrlCleanups: Array<() => void> = [];

/** Attach observers to the CTRL_ROOM Y.Doc for chat messages and document meta changes. */
export function attachCtrlObservers(): void {
  for (const cleanup of ctrlCleanups) cleanup();

  const ctrlDoc = getOrCreateDocument(CTRL_ROOM);
  ctrlCleanups = [
    makeCtrlChatObserver({ ctrlDoc, pushEvent, selectionBuffer }),
    makeCtrlMetaObserver({ ctrlDoc, pushEvent }),
    // The rest are pushed here so the Hocuspocus doc swap re-installs them.
    // #1733: record which connection last wrote the mode key.
    installModeProvenanceObserver(ctrlDoc),
    // #2358: the first Tandem mode after an unknown one asks the waiting decision again.
    installModeKnownObserver(ctrlDoc, noteModeObserved),
    installReviewChoiceSaver(ctrlDoc),
  ];

  console.error("[EventQueue] Attached CTRL_ROOM observers (chat + documentMeta)");
}

/** Reattach CTRL_ROOM observers after doc replacement. */
export function reattachCtrlObservers(): void {
  attachCtrlObservers();
}

/** Reset all module state. For tests only — do not call in production. */
export function resetForTesting(): void {
  buffer.length = 0;
  subscribers.clear();
  externalSubscribers.clear();
  revokeHooks.clear();
  emittedPayloadIds.clear();
  // One invariant with `emittedPayloadIds`: both maps are kept by the same
  // track/untrack pair, so clearing one alone would desync them.
  emittedPayloadIdsByDocument.clear();
  // Reset as a pair with emittedPayloadIds — see the WeakSet's docblock.
  trackedEvents = new WeakSet<TandemEvent>();
  forwardedEvents = new WeakSet<TandemEvent>();
  localPeriodWithheld = new WeakSet<TandemEvent>();
  selectionBuffer.clear();

  for (const cleanups of docObservers.values()) {
    for (const cleanup of cleanups) cleanup();
  }
  docObservers.clear();

  for (const cleanup of ctrlCleanups) cleanup();
  ctrlCleanups = [];
  resetReplyUndoForTests();

  // Delegate to registry — its cleanup loop is the only way to dispose
  // in-flight tombstone debounces across tests.
  fileSyncResetForTesting();

  dirtyResetForTesting();

  // `pushEvent` writes delivery-state module globals, so the two are one unit
  // of test state whether or not a given suite knows it. Without this, a file
  // that merely pushes events with a subscriber attached (sse-wake-filter, say)
  // leaves `forwardCount` and `pendingSince` set for whatever runs next, and
  // the leak only surfaces as a confusing failure in an unrelated suite.
  resetDeliveryStateForTests();
}
