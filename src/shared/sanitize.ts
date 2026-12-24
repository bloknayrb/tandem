import { attributionField } from "./client-attribution.js";
import type { Annotation } from "./types.js";

/** Raw annotation from Y.Map — may contain legacy `suggestion`/`question` types. */
export type RawAnnotation = Omit<Annotation, "type"> & { type: string };

/**
 * Does a stored `heldInSolo` value mark the record as held? (#2481)
 *
 * Fails CLOSED on anything that is not literally `false` or absent, mirroring
 * `replyPrivacyAllows` (#2460). `=== true` would be the natural spelling and it
 * fails OPEN: a marker stored as the string `"true"`, as `1` or as `null` is
 * not `=== true`, so in the indeterminate mode the record would reach Claude.
 * Every first-party writer stamps a real `true` or leaves the key absent, so a
 * non-boolean marker comes only from a stale tab, a session restore or a
 * hand-edited store. A reply is never sanitized on its way to the pull
 * surfaces, so this predicate, not `sanitizeAnnotation`, is what reads it.
 *
 * Every reader that decides whether a record is held goes through it:
 * `mode.ts#hideFromAI`, the release sweep that clears the marker
 * (`routes/mode-release.ts`), the reply seam's answered-item scan and
 * `sanitizeAnnotation` below, and the reply record's envelope schema
 * (`annotations/schema.ts`), so the hold and the release cannot disagree
 * about which records are held. The one deliberate `=== true` reader is the
 * server-side stamp's candidate filter (`annotations/held-in-solo.ts`): it
 * decides whether to WRITE a real `true`, so re-stamping a non-boolean marker
 * normalises it and never releases anything.
 */
export function isHeldInSoloMarker(value: unknown): boolean {
  return isSetMarker(value);
}

/**
 * Is a stored reply `private` value private? (#1000, ADR-027; #2594)
 *
 * The same fail-closed shape as {@link isHeldInSoloMarker}, for the same
 * reason: a reply is never sanitized (no `sanitizeReply`; observers hand it
 * over as a bare `map.get`), so a `private` stored as `"true"`, `1` or `null`
 * reaches its readers as is, and `=== true` reads it as public. Only `false`
 * and absent are public. Shared with the client, so both sides spell it once;
 * the reply schema (`annotations/schema.ts`) normalises through it too.
 *
 * **The inventory of readers is a test, not this comment:**
 * `tests/scripts/reply-field-predicates.test.ts` finds every read of
 * `private` and `heldInSolo` in `src/` and requires it to be an argument to
 * its field's predicate or a counted allowlist row with its reason, so a new
 * reader of any shape (truthiness, a comparison, an alias, a destructured key,
 * a Svelte template) turns `check` red.
 *
 * The bookkeeping markers below share the shape and the inventory (#2625).
 */
export function isPrivateReplyMarker(value: unknown): boolean {
  return isSetMarker(value);
}

/**
 * Is a stored reply or chat row's `inProgress` set? (#2360, #2625)
 *
 * An in-progress row is an acknowledgement ("I'm on it") and answers nothing.
 * Rows are never sanitized, so `=== true` read a stored `"true"`, `1` or
 * `null` as a FINAL answer: the user's item was marked handled and nobody
 * answered it. Set, a malformed marker leaves the item owed (Claude answers
 * it again, which is benign). The UI readers accept the opposite cost on
 * purpose: such a row keeps the "working" dots for up to their 10-minute cap,
 * raises no notification and stays out of a `.docx` export. The reply schema
 * normalises through it too (`annotations/schema.ts`).
 */
export function isInProgressMarker(value: unknown): boolean {
  return isSetMarker(value);
}

/**
 * Is a stored chat row's `superseded` set? (#2358 R3.7, #2625)
 *
 * A superseded acknowledgement answers nothing, so set-unless-`false`-or-absent
 * leaves a malformed row's message owed, the same direction as
 * {@link isInProgressMarker}. The chat pickup row then reads "waiting" (or
 * "local-stopped") beside such a row, for at most its 10-minute cap, which
 * matches the server handing the message out again.
 */
export function isSupersededMarker(value: unknown): boolean {
  return isSetMarker(value);
}

/** The shared fail-closed body: only literal `false` and absent are unset. */
function isSetMarker(value: unknown): boolean {
  return value !== false && value !== undefined;
}

/**
 * Discriminated union describing a lossy rewrite performed by
 * `sanitizeAnnotation`. Reported via the required `onLossy` callback so
 * callers can route the event to their own observability sink (server:
 * migration-log; client: dev console).
 *
 * NEW kinds added here MUST be handled in `relaySanitizationEvent`
 * (`src/server/annotations/migration-log.ts`) — extend
 * `LegacyMigrationKind` in lockstep.
 */
export type SanitizationEvent =
  | { kind: "flag-to-note"; id: string }
  | { kind: "question-to-comment"; id: string }
  | { kind: "malformed-suggestion-json"; id: string }
  | { kind: "unknown-type"; id: string; rawType: string }
  /**
   * @deprecated Never emitted by `sanitizeAnnotation` since Wave 8 (PR #756)
   * reversed the import-note→comment rewrite. Retained in the union so that
   * log-parsing tools and `relaySanitizationEvent` don't break on event streams
   * that pre-date W8. Do not add new call sites.
   */
  | { kind: "import-note-to-comment"; id: string }
  | { kind: "audience-conflict-resolved"; id: string };

/**
 * Required callback invoked once per lossy rewrite. Sync only — Promise
 * returns are forbidden at the type level. Errors thrown from the callback
 * are caught inside `sanitizeAnnotation` and logged to stderr; sanitize
 * never aborts mid-`.map()` because of a faulty relay.
 */
export type OnLossy = (event: SanitizationEvent) => void;

/**
 * `dismissReason` (auto-dismiss on deleted text), kept ONLY on a dismissed
 * record, so a path that copies a whole record into a new status (an edit, a
 * merge, a remap) cannot carry a stale reason with it. Status is read first:
 * the reason is not consulted at all on any other record.
 */
function dismissReasonField(ann: RawAnnotation): { dismissReason?: "text-deleted" } {
  return ann.status === "dismissed" && ann.dismissReason === "text-deleted"
    ? { dismissReason: "text-deleted" }
    : {};
}

/** What a sent-on note records of its promotion. `promotedAt` (#2461, the
 *  card's "Waiting" pill) is in no Claude-facing output schema, and the export
 *  drops it. */
function promotionFields(
  ann: Pick<Annotation, "promotedFrom" | "promotedAt">,
): Pick<Annotation, "promotedFrom" | "promotedAt"> {
  return {
    ...(ann.promotedFrom !== undefined ? { promotedFrom: ann.promotedFrom } : {}),
    ...(typeof ann.promotedAt === "number" && Number.isFinite(ann.promotedAt)
      ? { promotedAt: ann.promotedAt }
      : {}),
  };
}

/**
 * Normalize a legacy annotation into the unified shape.
 * - `suggestion` → `comment` with `suggestedText` + `content` (parsed from JSON)
 * - `question` → `comment` (directedAt removed per ADR-027)
 * - `flag` → `note` (ADR-027: audience-based model)
 * - Strips stray `color` from non-highlight entries (#245)
 * - Strips `directedAt` from comments (ADR-027)
 * - Preserves `rev` (the durable-annotation last-writer-wins counter — added
 *   by the on-disk schema, see `src/server/annotations/schema.ts`). `rev` is
 *   a server-internal durability concept, not a client-facing annotation
 *   field, so it doesn't appear on the `Annotation` union type. Passthrough
 *   here is load-bearing: without it every sanitize-then-write cycle in the
 *   MCP tools would reset `rev` to undefined and the sync observer would
 *   serialize `rev: 0` forever.
 *
 * `onLossy` is REQUIRED. Lossy rewrites — `flag→note`, `question→comment`,
 * malformed-suggestion-JSON, unknown-type → comment — fire one event each.
 * Making the callback required is the TS-level enforcement that prevents a
 * forgotten callsite from silently regressing observability.
 */
export function sanitizeAnnotation(
  input: Annotation | RawAnnotation,
  onLossy: OnLossy,
): Annotation {
  const ann = input as RawAnnotation;

  const emit = (event: SanitizationEvent): void => {
    try {
      onLossy(event);
    } catch (err) {
      // Never abort sanitize because of a faulty relay. The whole point of
      // the callback is observability — if it throws, log to stderr (which
      // the server redirects from console.warn) and move on.
      console.warn(`[sanitizeAnnotation] onLossy threw for ${event.kind}:`, err);
    }
  };

  // AR1: derive audience before `base` is built so it flows through all early-return paths.
  // "flag" is explicit — it hasn't been mutated to "note" at this point.
  // Import annotations are always private initially; users triage Word comments before Claude sees them.
  // Computing a default is normative behavior, not a lossy migration — no event emitted.
  const derivedAudience: "private" | "outbound" =
    ann.audience === "private" || ann.audience === "outbound"
      ? ann.audience
      : ann.author === "import" ||
          ann.type === "highlight" ||
          ann.type === "note" ||
          ann.type === "flag"
        ? "private"
        : "outbound";

  // Build a base with only AnnotationBase fields (strip legacy type-specific fields)
  const base = {
    id: ann.id,
    author: ann.author,
    range: ann.range,
    content: ann.content,
    status: ann.status,
    timestamp: ann.timestamp,
    ...(ann.relRange !== undefined ? { relRange: ann.relRange } : {}),
    ...(ann.textSnapshot !== undefined ? { textSnapshot: ann.textSnapshot } : {}),
    // #1486: must be listed, for the same reason as `rev` and `heldInSolo` —
    // this is a strict allowlist, and the undo path reads the flag off the
    // SANITIZED record. Stripped here, the guard reads `undefined`, decides the
    // snapshot is complete, and restores a 200-char prefix over the full text:
    // the exact corruption the flag exists to prevent, with the fix in place.
    ...(typeof ann.textSnapshotTruncated === "boolean"
      ? { textSnapshotTruncated: ann.textSnapshotTruncated }
      : {}),
    // #1486, same allowlist reasoning as the flag above — and the same failure
    // mode: stripped here, undo sees no structure, treats every newline as
    // literal, and silently rewrites block boundaries into soft wraps.
    //
    // Element-level, not just `Array.isArray`, because the rest of this
    // allowlist checks shapes rather than containers. Not load-bearing on its
    // own — `literalRestoreContent` re-validates every entry and degrades a bad
    // one to "literal", and the durable path is already gated by zod. What this
    // buys is that a malformed entry cannot reach the client at all, so the
    // client-side filter stays a backstop rather than the only check.
    ...(Array.isArray(ann.textSnapshotBreaks)
      ? {
          textSnapshotBreaks: ann.textSnapshotBreaks.filter(
            (b): b is { at: number; kind: "block" | "block-opaque" | "hard" } =>
              typeof b === "object" &&
              b !== null &&
              Number.isInteger((b as { at?: unknown }).at) &&
              ((b as { kind?: unknown }).kind === "block" ||
                (b as { kind?: unknown }).kind === "block-opaque" ||
                (b as { kind?: unknown }).kind === "hard"),
          ),
        }
      : {}),
    ...(ann.editedAt !== undefined ? { editedAt: ann.editedAt } : {}),
    ...(typeof ann.rev === "number" ? { rev: ann.rev } : {}),
    // WS-A2: preserve the Solo-hold marker through sanitize. Like `rev`, this
    // is stripped by the allowlist unless listed here — and every Claude-facing
    // read routes through sanitize, so without this the client badge and the
    // fail-closed-restart tiebreaker (which read `heldInSolo` on the sanitized
    // record) would see it as always-undefined. The marker gates the badge +
    // restart hold, NOT live hiding (that is server-authoritative mode-based).
    //
    // #2481: a non-boolean marker reads as HELD (`isHeldInSoloMarker`), never
    // as absent: dropping it would surface the record in the indeterminate
    // mode. It is normalised to a real `true`, so junk still never passes
    // through; the release sweep clears the raw value by the same predicate.
    ...(ann.heldInSolo === false
      ? { heldInSolo: false }
      : isHeldInSoloMarker(ann.heldInSolo)
        ? { heldInSolo: true }
        : {}),
    // #1770: same reason as `heldInSolo` and `rev` above — this is a STRICT
    // allowlist, so without this line every Claude-facing read strips
    // `resolvedBy` and the `userResponses` exclusion it exists for silently
    // never fires. Values are validated, not passed through: a garbage value is
    // dropped, which reads as "the user resolved it", the pre-#1770 default.
    ...(ann.resolvedBy === "user" || ann.resolvedBy === "claude"
      ? { resolvedBy: ann.resolvedBy }
      : {}),
    // Auto-dismissal's reason, allowlisted like `resolvedBy`. Kept ONLY on a
    // dismissed record, so a server path that copies a whole record into a new
    // status (an edit, a merge, a remap) cannot carry a stale reason with it.
    ...dismissReasonField(ann),
    // #2360: undo reads both off the SANITIZED record to give a reply-accepted
    // parent back its own proposal (or none). Stripped here, undo would leave
    // Claude's rewrite in the parent's `suggestedText` — on a user's comment,
    // text the user never wrote. Shapes validated like `resolvedBy`.
    ...(typeof ann.acceptedReplyId === "string" ? { acceptedReplyId: ann.acceptedReplyId } : {}),
    ...(typeof ann.priorSuggestedText === "string" || ann.priorSuggestedText === null
      ? { priorSuggestedText: ann.priorSuggestedText }
      : {}),
    // #1123 M3: the authoring agent's identity (local-model collaborator only).
    // sanitize is a strict allowlist, so without this line agentIdentity is
    // stripped on EVERY Claude-facing read and the provider byline silently
    // no-ops on the client. Dark-safe: absent ⇒ nothing added.
    ...(ann.agentIdentity !== undefined ? { agentIdentity: ann.agentIdentity } : {}),
    ...attributionField(ann.clientAttribution),
    audience: derivedAudience,
    ...promotionFields(ann),
    ...(ann.importSource !== undefined ? { importSource: ann.importSource } : {}),
  };

  // Guard: user-authored notes, highlights, and flags must never be outbound.
  // Flags are included because the flag-to-note migration below preserves audience;
  // without this guard a flag with explicit audience:"outbound" would become a
  // note with audience:"outbound", violating ADR-027.
  // Only author:"user" is guarded; import-promoted comments (author:"import") remain
  // outbound-eligible after their own type rewrite below.
  if (
    base.audience === "outbound" &&
    ann.author === "user" &&
    (ann.type === "note" || ann.type === "highlight" || ann.type === "flag")
  ) {
    base.audience = "private";
    emit({ kind: "audience-conflict-resolved", id: ann.id });
  }

  if (ann.type === "suggestion") {
    let suggestedText: string | undefined;
    let content: string;
    try {
      const parsed = JSON.parse(ann.content) as { newText?: string; reason?: string };
      suggestedText = parsed.newText;
      content = parsed.reason ?? "";
    } catch {
      emit({ kind: "malformed-suggestion-json", id: ann.id });
      content = ann.content;
    }
    return { ...base, type: "comment", content, suggestedText } as Annotation;
  }

  if (ann.type === "question") {
    emit({ kind: "question-to-comment", id: ann.id });
    return { ...base, type: "comment" } as Annotation;
  }

  if (ann.type === "highlight") {
    return {
      ...base,
      type: "highlight",
      color: (ann as Annotation & { color?: string }).color,
    } as Annotation;
  }

  // W8 (PR #756) reverses the #482 policy: imported Word reviewer comments
  // are now first-class private notes (`author: "import", type: "note",
  // audience: "private"`) until the user batch-promotes them via the
  // BatchPromoteBar. The previous import-note→comment rewrite leaked
  // un-promoted imports to Claude on every MCP read; falling through to
  // the note branch below keeps them in the private bucket.

  if (ann.type === "flag" || ann.type === "note") {
    if (ann.type === "flag") {
      emit({ kind: "flag-to-note", id: ann.id });
    }
    return { ...base, type: "note" } as Annotation;
  }

  if (ann.type === "comment") {
    return {
      ...base,
      type: "comment",
      ...(ann.suggestedText !== undefined ? { suggestedText: ann.suggestedText } : {}),
    } as Annotation;
  }

  // Truly unknown type — coerce to comment
  emit({ kind: "unknown-type", id: ann.id, rawType: ann.type });
  return { ...base, type: "comment" } as Annotation;
}

/**
 * An annotation's identity is its Y.Map key, never its stored `id`.
 *
 * Every minting path stores a record under its own id, but a browser CRDT
 * update, a session blob or the `.docx` drift path can leave a record under
 * key K whose stored `id` is X. A reader that took `value.id` as identity then
 * misdirected every write keyed by it onto the record really stored at X.
 *
 * Returns `rec` itself when the ids agree: well-formed data keeps its exact
 * reference, which object-keyed callers rely on. Always stamp AFTER
 * `sanitizeAnnotation` (`atMapKey(key, sanitizeAnnotation(value, …))`), never
 * sanitize a stamped copy: sanitize may return the raw value, and its
 * `onLossy` events deliberately still name the stored id.
 */
export function atMapKey<T extends { id: string }>(key: string, rec: T): T {
  return rec.id === key ? rec : { ...rec, id: key };
}
