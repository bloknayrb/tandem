// Annotation → Word-comment export gate (#1068, #576 v1.1).
//
// Decides WHICH annotations become Word comments on .docx save and resolves
// their current document ranges. The OOXML emission itself (CommentRangeStart/
// End markers + comments.xml) lives in `docx-export.ts`; this module is the
// privacy and correctness boundary in front of it.
//
// ADR-027 GATE (must be preserved by any future change):
//   ADR-027 governs CLAUDE visibility, not the .docx file round-trip. Two kinds
//   of annotation reach this file: (A) user/Claude comments destined for Claude,
//   and (B) imports — Word comments that CAME FROM the source .docx, stored as
//   private notes (Claude-invisible) but written back to the same file on save.
//   Writing an import back to its own file is content preservation, NOT Claude
//   exposure — the annotation-reading surfaces (`tandem_getAnnotations`,
//   `tandem_exportAnnotations`, channel) are untouched by this module.
//
//   ONE Claude-visible datum does originate here (#1142 G3):
//   `commentExportDowngrades`' integrity line carries a COUNT of comments whose
//   location could not be found. That count is drawn from the candidate set
//   above, which by design includes imported private notes — so it discloses
//   "some comment was dropped" without disclosing which, who, or what. This is
//   the same channel, same derivation and same wording as the shipped
//   `integrityWarningLines` comment-loss advisory (docx-verify.ts), which is
//   already computed from this module's output; it is consistent with the
//   existing boundary rather than a new crossing. The flattened-reply count is
//   deliberately NOT returned in `SaveResult` at all — it would count private
//   imported replies, and it is a formatting downgrade, not a loss.
//
//   - An ANNOTATION is exported when EITHER:
//       (A) `type === "comment"` AND `audience !== "private"` AND
//           `status === "pending"`  (the user/Claude comment path), OR
//       (B) it is an IMPORT ROUND-TRIP — `isImportRoundtrip(ann)`: `author ===
//           "import"` AND a populated `importSource` (see the predicate). Imports
//           bypass the type, audience, AND status gates: they are file content,
//           not Claude-facing, and Bryan's directive is "imported comments
//           should not be dropped" — even an accepted/dismissed import round-trips
//           (status is Tandem's review state, not the file's content). Only an
//           explicit DELETE (removal from the annotation map) drops an import.
//   - The import predicate (annotations AND replies) keys on `author ===
//     "import"` AND a corroborating field (`importSource` / `importAuthor`),
//     never on `author` alone: the `.passthrough()` durable envelope
//     enum-validates `author` but does NOT cross-validate it against the import
//     metadata, so `author:"import"` alone must not bypass the gate. A genuine
//     import always populates the corroborating field.
//   - User-authored `note`/`highlight` and user-authored `private` replies
//     NEVER satisfy the import predicate, so they are never exported.
//   - Replies: `private` replies are exported ONLY when they are import replies
//     (`author === "import"` AND a populated `importAuthor`) — imported Word
//     reply threads round-trip back to the file; note-authored and other private
//     replies never export. Privacy is a durable property of the reply.
//
// Range resolution mirrors the read paths: `refreshRange` resolves the CRDT
// `relRange` first and falls back to flat offsets (read-only here — no Y.Map
// writes, no transactions; nothing this module runs may mutate the Y.Doc, and
// `prepareExportComments` in particular is called twice per save on an
// unmutated doc and must return the same set both times). Ranges that no longer
// resolve are skipped with a stderr warning instead of failing the save.
//
// The ONE Y.Doc write the .docx save owes the annotation map is deliberately
// not here: `reconcileImportCommentIds` (docx-comments.ts) rewrites a stored
// `importSource.commentId` to the `w:id` this module allocated, and the save
// path calls it AFTER the bytes land — see `ExportComment.annotationId`.
//
// Threaded replies: docx@9.6 cannot emit `commentsExtended.xml` (the part
// Word uses for reply threading), so exportable replies are FLATTENED into
// the comment body as attributed paragraphs. See the #1068 PR for the
// empirical evidence and trade-offs.

import type * as Y from "yjs";
import { clientAttributionLabel } from "../../shared/client-attribution.js";
import { Y_MAP_ANNOTATION_REPLIES, Y_MAP_ANNOTATIONS } from "../../shared/constants.js";
import {
  atMapKey,
  isInProgressMarker,
  isPrivateReplyMarker,
  sanitizeAnnotation,
} from "../../shared/sanitize.js";
import type { Annotation, AnnotationReply } from "../../shared/types.js";
import { extractText } from "../mcp/document-model.js";
import {
  describeRangeFailure,
  refreshRange,
  splitsSurrogatePair,
  validateFlatRange,
} from "../positions.js";
import { reusableWordId } from "./docx-comment-id.js";
import { keysDriftIndex } from "./docx-comments.js";

/**
 * The restore promise every integrity advisory ends with. ONE definition,
 * because the verifier's advisories and this module's land adjacent in a single
 * `integrityWarnings` list — two phrasings of the same promise in one list reads
 * as two different guarantees. Honest about WHAT is recoverable: the snapshot is
 * the file as first opened this session (0a), not the immediately-prior save.
 *
 * It lives here rather than in docx-verify.ts, its more natural home, only for
 * dependency direction: verify already imports this module, so defining it there
 * would close a cycle.
 */
export const BACKUP_RESTORE_TAIL =
  "the original version of this file is backed up and can be restored";

/** A privacy-gated, range-resolved comment ready for OOXML emission. */
export interface ExportComment {
  /** Numeric Word `w:id`. Unique within one export. */
  id: number;
  /** Word comment author display name. */
  author: string;
  /** Word comment initials (derived from `author`). */
  initials: string;
  /** Comment creation date (from the annotation timestamp). */
  date: Date;
  /** Resolved flat-offset range start (current Y.Doc coordinates). */
  from: number;
  /** Resolved flat-offset range end (current Y.Doc coordinates). */
  to: number;
  /**
   * Comment body, one entry per Word comment paragraph. The FIRST entries are
   * always the annotation content verbatim (split on newlines) so a promoted
   * import without suggestion/replies round-trips to an identical
   * `importAnnotationId` body hash. Suggestion text and flattened replies
   * append AFTER the content.
   */
  bodyParagraphs: string[];
  /**
   * How many replies were flattened into `bodyParagraphs` for this comment
   * (#1142 G3). Set at the flattening site itself so the reported count can
   * never drift from what is actually written — deriving it by re-running the
   * privacy gate, or by counting `"Reply from "` prefixes in the body, would
   * both be wrong (the second false-positives on user text). Count only: it
   * feeds a count-only export-downgrade line and never names a replier.
   *
   * EXPORT-SIDE TELEMETRY ONLY — deliberately NOT part of round-trip identity.
   * A live comment carries `flattenedReplies: 2` while its reimported twin
   * carries 0 (the flattened text comes back as body paragraphs, not replies),
   * so a structural deep-equal between the two generations would false-fire as
   * comment loss. `commentKey` (docx-verify.ts) reads only `author` +
   * `bodyParagraphs` — keep it that way.
   */
  flattenedReplies: number;
  /**
   * The map key of the annotation this comment was built from (#1693).
   *
   * Present so the save path can reconcile the stored `importSource.commentId`
   * against the `w:id` this export ACTUALLY wrote — see
   * `reconcileImportCommentIds` (docx-comments.ts). Without the link the caller
   * has an id and a body and no way to say which record produced them, and a
   * body match is not one: two comments may legitimately carry identical text.
   *
   * EXPORT-SIDE LINKAGE ONLY, for the same reason `flattenedReplies` is
   * telemetry only: the reimported twin's `annotationId` is a fresh
   * `importAnnotationId` derived from the written `w:id`, never the live
   * record's key, so a structural deep-equal across the two generations would
   * false-fire. `commentKey` (docx-verify.ts) reads only `author` +
   * `bodyParagraphs` — keep it that way.
   */
  annotationId: string;
  /**
   * Map keys of the OTHER records that named this comment's stored `w:id` and
   * were collapsed into it by the ghost-pair rule (#1693 review round 2).
   * Empty for the overwhelming majority of comments.
   *
   * Two things depend on it, and the second is why it has to be carried rather
   * than recomputed:
   *
   *   - their exportable replies are flattened into THIS `bodyParagraphs`, so
   *     the collapse loses no reply text (`exportableReplies`);
   *   - `reconcileImportCommentIds` rewrites THEIR stored
   *     `importSource.commentId` to `id` as well, not just the kept record's.
   *     Healing only the keeper is what made the collapse a one-shot: the pair
   *     would then name two different ids, `keysDriftIndex` would bucket them
   *     separately on the next save, and the export would write two Word
   *     comments for one original — the #1448 symptom the collapse exists to
   *     prevent, arriving one save later and with no log line.
   *
   * EXPORT-SIDE LINKAGE ONLY, exactly like `annotationId`: a reimported twin
   * carries `[]`, so `commentKey` (docx-verify.ts) must keep ignoring it.
   */
  suppressedAnnotationIds: string[];
}

/**
 * Why `prepareExportComments` dropped a comment. A CLOSED enum on purpose: the
 * three resolve-failure sites log `ann.id` and the raw `[from, to]` offsets to
 * stderr, and typing this as `string` would invite a caller to forward one of
 * those messages into a report line — flat offsets are positional metadata about
 * document content. The reasons are aggregated into a single undifferentiated
 * total by `commentExportDowngrades`; no reason is ever surfaced on its own.
 */
export type ExportSkipReason = "malformed" | "range-failed" | "invalid-range" | "out-of-bounds";

/**
 * Import round-trip predicate: an annotation that ORIGINATED from the source
 * .docx (a Word comment) and must be written back to it on save.
 *
 * Keyed on `author === "import"` AND a populated `importSource.author`, never on
 * `author` alone. The durable store's `.passthrough()` envelope (annotations/
 * schema.ts) enum-validates `author` but does NOT cross-validate it against
 * `importSource`, so a tampered/legacy `<hash>.json` record carrying
 * `author:"import"` + user content but no `importSource` must not be enough to
 * bypass the privacy gate and leak into a shared file. A genuine import always
 * populates `importSource` (docx-comments.ts injection); requiring it restores
 * belt-and-suspenders alongside the (now import-bypassed) type and audience
 * gates. (A determined local attacker who hand-edits the at-rest JSON can forge
 * both fields — but that is not an escalation: they can already edit the target
 * .docx directly.) `importSource.commentId` is deliberately NOT required — it is
 * about w:id stability, not provenance, and pre-#1068 import notes lack it.
 */
function isImportRoundtrip(ann: Annotation): boolean {
  return (
    ann.author === "import" &&
    typeof ann.importSource?.author === "string" &&
    ann.importSource.author.length > 0
  );
}

/**
 * Which of two records naming ONE stored `w:id` gets written. Higher wins.
 *
 * The same ordering the import-side drift index uses when it finds a duplicate
 * bucket (`docx-comments.ts`): a record the user promoted out of an import is
 * the one carrying their edits, so it outranks the note; any non-import record
 * outranks a raw import note for the same reason. Equal ranks are broken by
 * annotation id at the call site, so nothing here depends on Y.Map order.
 */
function ghostRank(ann: Annotation): number {
  if (ann.promotedFrom === "note") return 2;
  if (ann.author !== "import") return 1;
  return 0;
}

/**
 * Reply analogue of `isImportRoundtrip`: an imported Word reply that round-trips
 * back to its source file. Same corroboration rationale — `author === "import"`
 * alone is insufficient under the `.passthrough()` envelope; require a populated
 * `importAuthor`, which the genuine injection path always sets (reply author
 * defaults to "Unknown", never empty — `parseCommentMetadata`). This keeps the
 * reply gate symmetric with the annotation gate.
 */
function isImportReply(reply: AnnotationReply): boolean {
  return (
    reply.author === "import" &&
    typeof reply.importAuthor === "string" &&
    reply.importAuthor.length > 0
  );
}

function authorLabel(ann: Annotation): string {
  const imported = ann.importSource?.author?.trim();
  if (imported) return imported;
  if (ann.author === "claude") return clientAttributionLabel(ann.clientAttribution) ?? "Claude";
  if (ann.author === "user") return "User";
  return "Imported";
}

function initialsFor(label: string): string {
  const initials = label
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 3)
    .map((part) => part[0].toUpperCase())
    .join("");
  return initials || "T";
}

function replyAuthorLabel(reply: AnnotationReply): string {
  if (reply.author === "claude") return clientAttributionLabel(reply.clientAttribution) ?? "Claude";
  if (reply.author === "user") return "User";
  return reply.importAuthor?.trim() || "Imported";
}

/** Minimal structural guard for raw Y.Map values before sanitize/refresh. */
function isAnnotationShaped(value: unknown): value is Annotation {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  const range = v.range as Record<string, unknown> | undefined;
  return (
    typeof v.id === "string" &&
    typeof v.content === "string" &&
    typeof range === "object" &&
    range !== null &&
    typeof range.from === "number" &&
    typeof range.to === "number"
  );
}

/**
 * Collect exportable (non-private) replies for a SET of annotation ids, oldest
 * first across the whole set.
 *
 * A set rather than one id because of the ghost-pair collapse (#1693 review
 * round 2): when two records naming one stored `w:id` are collapsed to a single
 * Word comment, replies parented to the SUPPRESSED record still belong in the
 * file. They are matched strictly on `reply.annotationId`, so leaving them
 * behind drops them from the saved `.docx` AND from the comment-loss advisory
 * (which counts range failures, not this) — a silent loss of the colleague's
 * Word reply, and a regression against the pre-collapse behaviour where both
 * records exported and the reply survived on the ghost's comment.
 *
 * The merged set is NOT de-duplicated by text. The suppressed record is a twin
 * of the kept one, but their replies are not: export FLATTENS replies into the
 * comment body, so a reply that already round-tripped comes back as body text
 * and never as a second reply record. A text-equality filter would therefore
 * catch nothing that actually occurs while introducing a fresh silent drop for
 * a colleague who genuinely replied twice with the same words.
 */
function exportableReplies(
  repliesMap: Y.Map<unknown>,
  annotationIds: ReadonlySet<string>,
): AnnotationReply[] {
  const out: AnnotationReply[] = [];
  repliesMap.forEach((value) => {
    if (typeof value !== "object" || value === null) return;
    const reply = value as AnnotationReply;
    if (!annotationIds.has(reply.annotationId)) return;
    // ADR-027/#1000: private replies never reach Claude. The .docx file
    // round-trip is a separate boundary: an imported Word reply (isImportReply)
    // is written back to the file it came from even though it's private. A
    // user-authored private reply (note-authored, or a private reply on an
    // imported comment) never exports, and an `author:"import"` reply lacking
    // the corroborating `importAuthor` is treated as untrusted (fail closed).
    // `private` is read through the fail-closed predicate (#2594): `=== true`
    // would write a reply stored with `private: "true"` into the user's file.
    if (isPrivateReplyMarker(reply.private) && !isImportReply(reply)) return;
    // #2360: an in-progress Claude reply ("I'm on it") is bookkeeping, not an
    // answer. Written into the user's file it is noise, and with no answer
    // after it, it would stand as Claude's last word. Only a lit build writes
    // one (ownership), so a dark export is unchanged.
    if (isInProgressMarker(reply.inProgress)) return;
    if (typeof reply.id !== "string") return;
    if (typeof reply.text !== "string" || reply.text.length === 0) return;
    out.push(reply);
  });
  out.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0) || a.id.localeCompare(b.id));
  return out;
}

/** Split annotation/reply text into Word comment paragraphs. */
function toParagraphLines(text: string): string[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  return lines.length > 0 ? lines : [""];
}

/**
 * Build the privacy-gated, range-resolved Word comment list for a .docx save.
 *
 * READ-ONLY on the Y.Doc: range resolution uses `refreshRange` without a map
 * argument, so no Y.Map writes and no transactions occur during export.
 *
 * Annotations whose ranges no longer resolve (CRDT anchors dead AND flat
 * offsets out of bounds/inverted) are skipped with a stderr warning — a save
 * must never fail because one annotation went stale.
 *
 * `onSkip` makes those drops COUNTABLE (#1142 G3) — they were previously only a
 * stderr line, and Phase 0e structurally cannot see them (see
 * `commentExportDowngrades`). It is optional, so the three pre-existing call
 * sites are untouched. Supplying it also silences THIS MODULE'S stderr for the
 * call: a counting caller runs in addition to the export and verify calls, which
 * already log the same drops. (It does not silence everything — `refreshRange`
 * emits its own partial/inverted-range warnings independently — so net volume is
 * unchanged, not reduced.) The reason is a closed enum carrying no annotation id
 * and no offsets: it reaches a Claude-visible surface, so it must never become a
 * content oracle.
 */
export function prepareExportComments(
  doc: Y.Doc,
  onSkip?: (reason: ExportSkipReason) => void,
): ExportComment[] {
  // Counting call → stay quiet; the export + verify calls own the logging.
  const warn = onSkip ? () => {} : (msg: string): void => console.error(msg);
  const map = doc.getMap(Y_MAP_ANNOTATIONS);
  if (map.size === 0) return [];
  const repliesMap = doc.getMap(Y_MAP_ANNOTATION_REPLIES);

  const candidates: Annotation[] = [];
  // Every `w:id` any stored record still claims, gathered BEFORE any gate and
  // from every value in the map — the malformed ones, the resolved user
  // comments, the private notes, the records whose ranges will fail to resolve
  // below. `allocate()` must not mint one of these (#1693 review).
  //
  // The blind spot this closes: seeding only from the EXPORTED set let
  // `allocate()` hand out an id another stored record already named, and
  // `reconcileImportCommentIds` then wrote that id onto the record it was minted
  // for — so two records durably claimed one `w:id`. The next open's drift index
  // buckets both under it, logs a duplicate, keeps one by its own preference
  // rule, and can re-anchor the survivor onto the OTHER Word comment's content.
  // Before the reconcile existed the collision was transient (the unexported
  // record kept its own, usually non-numeric, stored id); the reconcile is what
  // makes stored ids converge on this allocator's 1, 2, 3… space, and therefore
  // what makes the collision reachable.
  const claimedWordIds = new Set<number>();
  map.forEach((value, key) => {
    const stored =
      typeof value === "object" && value !== null
        ? (value as { importSource?: { commentId?: unknown } }).importSource?.commentId
        : undefined;
    if (typeof stored === "string") {
      const claimed = reusableWordId(stored);
      if (claimed !== null) claimedWordIds.add(claimed);
    }
    if (key === "" || !isAnnotationShaped(value)) {
      // A FOURTH drop, earlier and previously entirely silent (no log, no
      // counter): a durable record that lost or corrupted its id/content/range
      // is a real Word comment that will not be written. Counting it matters —
      // omitting it would under-report on the surface built to stop
      // under-reporting.
      onSkip?.("malformed");
      return;
    }
    // Identity is the map key (`atMapKey`), so the export row, its replies and
    // `reconcileImportCommentIds`' write all target the record's own key, never
    // a record stored at its stale `value.id`. Stamped after sanitize.
    const ann = atMapKey(
      key,
      sanitizeAnnotation(value, (event) => {
        warn(`[docx-comment-export] sanitize rewrote ${event.id}: ${event.kind}`);
      }),
    );
    // ADR-027 gate — see module header. Import round-trips (author:"import" +
    // importSource) bypass the type/audience/status gates: they are file content
    // written back to their own .docx, Claude-invisible throughout. User notes/
    // highlights and user-private content never satisfy the predicate, so they
    // stay excluded by every clause. Sanitize runs FIRST (above) so this sees
    // the canonicalized record; the admitted import set is exactly
    // {author:"import" + importSource} × {note, private-comment}.
    const importRoundtrip = isImportRoundtrip(ann);
    if (ann.type !== "comment" && !importRoundtrip) return; // never user notes/highlights
    if (ann.audience === "private" && !importRoundtrip) return; // defense-in-depth
    if (ann.status !== "pending" && !importRoundtrip) return; // resolved user comments drop
    candidates.push(ann);
  });
  if (candidates.length === 0) return [];

  // AFTER the gate, not before: `extractText` walks the whole document, and a
  // .docx carrying only highlights or private notes has nothing to export. This
  // function runs twice per save on the live doc (the downgrade count, then the
  // export — the verifier is handed the first result rather than recomputing),
  // so a wasted walk here is a wasted walk twice over.
  const fullText = extractText(doc);
  const docLength = fullText.length;

  // Resolve each candidate's CURRENT range: relRange first, flat fallback
  // (refreshRange does both, read-only without a map argument).
  const resolved: Array<{ ann: Annotation; from: number; to: number }> = [];
  for (const ann of candidates) {
    const refreshed = refreshRange(ann, doc);
    if (refreshed.kind === "failed") {
      warn(`[docx-comment-export] Skipping comment ${ann.id}: CRDT range resolution failed`);
      onSkip?.("range-failed");
      continue;
    }
    let { from, to } = refreshed.annotation.range;

    // Export is NOT symmetric with capture: capture only SCORES, this writes a
    // file. A mid-pair offset reaches `emitTextSegments`, which splits a run
    // with `s.slice(0, take)` — one TextRun ends on a lone high surrogate, the
    // next starts on a lone low one, and the zip's UTF-8 encode turns both into
    // U+FFFD. The emoji is destroyed in the saved .docx, caused by a comment,
    // on a save that changed nothing else (#1448 class). So SNAP outward (#1752).
    //
    // The predicate is the PAIRED one, the same `splitsSurrogatePair` the
    // validator uses. The one-sided `isLowSurrogate(charCodeAt(i))` it replaced
    // asks what is AT `i` without asking what precedes it, so it fires on ANY
    // lone low surrogate — one at offset 0, or one following a non-high unit —
    // where nothing is split and there is nothing to snap off. At offset 0 that
    // produced `from = -1` and the comment was then dropped as `out-of-bounds`;
    // elsewhere it silently widened the exported comment by a character.
    //
    // A SINGLE outward step is total: an offset splits a pair only when the unit
    // before is high and the unit at is low, and stepping either way lands
    // outside that one boundary, so the snapped range can never still split one.
    // (Verified by exhaustive sweep over 4-unit strings × every `(from, to)`.)
    // The `invalid-range` arm below is therefore unreachable via `surrogate`; it
    // is kept because `out-of-bounds`, `inverted` and `non-integer` are not, and
    // because an arm removed on an unreachability argument is how the next
    // change to the snap becomes a corrupt file. It is not a second LAYER, and
    // must not be described as one.
    const origFrom = from;
    const origTo = to;
    if (splitsSurrogatePair(fullText, from)) from--;
    if (splitsSurrogatePair(fullText, to)) to++;
    if (from !== origFrom || to !== origTo) {
      // `warn`, so this is quiet on the counting call and printed once on the
      // real export pass — the snap changes the bytes written to the user's file,
      // so it belongs in the log the export owns, not in the count.
      warn(
        `[docx-comment-export] Snapped comment ${ann.id} off a surrogate pair: ` +
          `[${origFrom}, ${origTo}] → [${from}, ${to}]`,
      );
    }

    // `allowEmpty`: a point comment (from === to) is legal here and always was.
    const validation = validateFlatRange(fullText, from, to, { allowEmpty: true });
    if (!validation.ok) {
      // Every `RangeInvalidReason` has an arm here, and these counts feed the
      // comment-loss advisory. Note what that advisory does with them, so the
      // mapping is not over-read: `document-service.ts` collapses the whole
      // `ExportSkipReason` set into `unresolved` / `malformed` under a catch-all
      // `else`, so a NEW reason arriving with no arm would land in
      // `invalid-range` here and still be counted as a loss — the exhaustiveness
      // buys the right BUCKET, not the difference between counted and dropped.
      const reason: ExportSkipReason =
        validation.code === "INVALID_RANGE" && validation.reason === "out-of-bounds"
          ? "out-of-bounds"
          : "invalid-range";
      warn(
        `[docx-comment-export] Skipping comment ${ann.id}: range [${from}, ${to}] ` +
          `rejected (${describeRangeFailure(validation)}) against document length ${docLength}`,
      );
      onSkip?.(reason);
      continue;
    }
    resolved.push({ ann: refreshed.annotation, from, to });
  }
  if (resolved.length === 0) return [];

  // ONE Word comment per original (#1693 review). Two resolved records naming
  // the same stored `importSource.commentId` are the ghost pair, and this is the
  // last place before the bytes where the pair can be collapsed.
  //
  // The pair is reachable on every path where `injectCommentsAsAnnotations` runs
  // against an EMPTY annotation map, which the import-side drift index cannot
  // help with because there is nothing in it to look up: a cold `openFromDisk`
  // (`documents/open.ts` runs `loadContentIntoDoc` BEFORE `wireAnnotationStore`
  // → `loadAndMerge`) and `tandem_open force: true` (`documents/populate.ts`
  // clears the map, then injects). The freshly injected note lands under
  // `importAnnotationId(<the id in the file>, …)` while the promoted record
  // merges back under the key it was minted with, so the document holds two
  // records over one span — and both pass the gates above, the note through the
  // `isImportRoundtrip` bypass and the promotion as a pending outbound comment.
  // Without this collapse the next save writes TWO Word comments for one
  // original, which is an unexpected change to the user's file (#1448).
  //
  // Preference mirrors the import-side index build: the record the user PROMOTED
  // wins, then any non-import record, then the lexicographically smaller
  // annotation id so the choice does not depend on Y.Map iteration order. It
  // runs after range resolution deliberately — a promotion whose range no longer
  // resolves is already gone, and leaving the note to carry the comment writes it
  // rather than losing it.
  //
  // NOT counted through `onSkip`: the comment is written, once, and nothing the
  // suppressed record carried is dropped — its replies are flattened into the
  // kept comment's body below, and the save path points its stored `w:id` at
  // the one written. `onSkip` feeds the comment-LOSS advisory, and reporting a
  // suppressed duplicate there would tell the user a comment vanished when none
  // did.
  //
  // `keysDriftIndex` is the injectivity gate, imported rather than restated: a
  // stored id AT or PAST `IMPORT_COMMENT_ID_MAX` may be the truncation of a
  // longer `w:id`, so two DISTINCT Word comments can store the same string and
  // collapsing them would delete one from the user's file. Those degrade to the
  // duplicate the drift index already accepts for them — the same boundary,
  // failing the same conservative way.
  const keptForCommentId = new Map<string, { ann: Annotation; from: number; to: number }>();
  // Keyed by the stored `w:id` rather than by the kept record's key, so a later
  // entry that OUTRANKS the current keeper inherits the ids already collapsed
  // under it. Keying by keeper would strand them on a record that is itself
  // about to be suppressed.
  const suppressedByCommentId = new Map<string, string[]>();
  for (const entry of resolved) {
    const cid = entry.ann.importSource?.commentId;
    if (!keysDriftIndex(cid)) continue;
    const prev = keptForCommentId.get(cid);
    if (!prev) {
      keptForCommentId.set(cid, entry);
      continue;
    }
    const entryRank = ghostRank(entry.ann);
    const prevRank = ghostRank(prev.ann);
    const entryWins =
      entryRank > prevRank || (entryRank === prevRank && entry.ann.id < prev.ann.id);
    const kept = entryWins ? entry : prev;
    const dropped = entryWins ? prev : entry;
    keptForCommentId.set(cid, kept);
    const suppressed = suppressedByCommentId.get(cid);
    if (suppressed) suppressed.push(dropped.ann.id);
    else suppressedByCommentId.set(cid, [dropped.ann.id]);
    // `JSON.stringify`, not bare interpolation: `cid` came out of the user's
    // `.docx` and the length gate above bounds it but does not stop a newline or
    // a NUL forging a log line (#1693 finding 3, the same class `logId` answers
    // in `docx-comments.ts`). The escaping is what makes it one line.
    warn(
      `[docx-comment-export] Duplicate stored comment id ${JSON.stringify(cid)}: ` +
        `writing ${kept.ann.id} once, suppressing ${dropped.ann.id}`,
    );
  }
  const exportable = resolved.filter((entry) => {
    const cid = entry.ann.importSource?.commentId;
    return !keysDriftIndex(cid) || keptForCommentId.get(cid) === entry;
  });

  // Stable output order: document position, then id.
  exportable.sort((a, b) => a.from - b.from || a.to - b.to || a.ann.id.localeCompare(b.ann.id));

  // Allocate w:id values. Promoted imports reuse their original Word id
  // (importAnnotationId stability); everything else gets the next free id that
  // no stored record already claims.
  const usedIds = new Set<number>();
  const reserved = new Map<string, number>();
  for (const { ann } of exportable) {
    const original = reusableWordId(ann.importSource?.commentId);
    if (original !== null && !usedIds.has(original)) {
      usedIds.add(original);
      reserved.set(ann.id, original);
    }
  }
  let nextId = 1;
  const allocate = (): number => {
    while (usedIds.has(nextId) || claimedWordIds.has(nextId)) nextId++;
    usedIds.add(nextId);
    return nextId;
  };

  const out: ExportComment[] = [];
  for (const { ann, from, to } of exportable) {
    const label = authorLabel(ann);
    const bodyParagraphs = toParagraphLines(ann.content);
    if (ann.type === "comment" && ann.suggestedText) {
      bodyParagraphs.push("", `Suggested replacement: ${ann.suggestedText}`);
    }
    // The records this one absorbed, if any. Their replies are flattened into
    // THIS body (see `exportableReplies`) and the save path reconciles their
    // stored `w:id` onto the one written here (see `suppressedAnnotationIds`).
    const cid = ann.importSource?.commentId;
    const suppressedAnnotationIds = keysDriftIndex(cid)
      ? (suppressedByCommentId.get(cid) ?? [])
      : [];
    const replies = exportableReplies(repliesMap, new Set([ann.id, ...suppressedAnnotationIds]));
    for (const reply of replies) {
      const replyLines = toParagraphLines(reply.text);
      bodyParagraphs.push("", `Reply from ${replyAuthorLabel(reply)}: ${replyLines[0]}`);
      bodyParagraphs.push(...replyLines.slice(1));
    }
    out.push({
      id: reserved.get(ann.id) ?? allocate(),
      author: label,
      initials: initialsFor(label),
      date: new Date(Number.isFinite(ann.timestamp) ? ann.timestamp : Date.now()),
      from,
      to,
      bodyParagraphs,
      flattenedReplies: replies.length,
      annotationId: ann.id,
      suppressedAnnotationIds,
    });
  }
  return out;
}

/**
 * The comment half of a `.docx` save's fidelity reporting (#1142 G3). Two
 * previously-unreported outcomes, routed to DIFFERENT channels because they
 * mean different things to the user — `FidelityReport`'s channel contract
 * (shared/types.ts) splits on user meaning, not on provenance:
 *
 *   - `downgrades` — replies are FLATTENED into the parent comment body because
 *     docx@9.6 can't emit `commentsExtended.xml` (module header). ANNOUNCED and
 *     expected: the reply TEXT is still written, only the thread structure is
 *     lost. Persisted to the calm `exportDowngrades` notice and deliberately
 *     NOT returned in `SaveResult` — imported Word reply threads round-trip by
 *     design (#1000), so nearly every colleague-reviewed `.docx` has them, and
 *     a per-save toast for a non-loss would be pure fatigue.
 *   - `integrity` — a comment whose range no longer resolves is dropped from
 *     the file entirely, with only a stderr line. UNEXPECTED loss, and restore
 *     is the correct remedy, so it belongs in the louder channel that carries
 *     the restore on-ramp. Phase 0e cannot catch it: `verifyDocxRoundtrips`
 *     builds its `expectedComments` from this same already-reduced output, so
 *     the dropped comment is absent from BOTH sides of the comparison and the
 *     verify passes clean. Its wording matches `integrityWarningLines`' existing
 *     comment-loss advisory, which is derived from the same candidate set.
 *
 * Counts and fixed strings only — no replier names, no annotation ids, no skip
 * reasons. Both channels reach the persistent report, and `integrity` also
 * reaches Claude via `tandem_save`.
 */
export function commentExportDowngrades(
  comments: ExportComment[],
  skipped: { unresolved: number; malformed: number },
): { downgrades: string[]; integrity: string[] } {
  const downgrades: string[] = [];
  const integrity: string[] = [];
  const replies = comments.reduce((sum, c) => sum + c.flattenedReplies, 0);
  if (replies > 0) {
    downgrades.push(
      replies === 1
        ? "1 comment reply flattened into its parent comment (Word reply threads aren't supported)"
        : `${replies} comment replies flattened into their parent comments ` +
            "(Word reply threads aren't supported)",
    );
  }
  // Reported apart, because they are different claims. A comment whose RANGE
  // failed to resolve got past the ADR-027 gate — it was going to be written and
  // wasn't. A MALFORMED record is rejected before that gate, so we cannot even
  // tell whether it was a comment: it may well have been a highlight or a
  // private note that would never have been exported. Folding the two would tell
  // a user their comment vanished when nothing of the sort happened — on the one
  // surface built to be trustworthy about loss.
  if (skipped.unresolved > 0) {
    const n = skipped.unresolved;
    integrity.push(
      `${n === 1 ? "1 comment was" : `${n} comments were`} dropped because ` +
        `${n === 1 ? "its" : "their"} location could no longer be found — ` +
        BACKUP_RESTORE_TAIL,
    );
  }
  if (skipped.malformed > 0) {
    const n = skipped.malformed;
    integrity.push(
      `${n === 1 ? "1 damaged annotation record" : `${n} damaged annotation records`} could ` +
        `not be read, so anything ${n === 1 ? "it" : "they"} anchored was not written — ` +
        BACKUP_RESTORE_TAIL,
    );
  }
  return { downgrades, integrity };
}
