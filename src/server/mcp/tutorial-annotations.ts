import path from "path";
import * as Y from "yjs";

import { TUTORIAL_ANNOTATION_PREFIX, Y_MAP_ANNOTATIONS } from "../../shared/constants.js";
import { isDetached } from "../../shared/detached.js";
import { withInternal } from "../../shared/origins.js";
import { type RawAnnotation, sanitizeAnnotation } from "../../shared/sanitize.js";
import type { Annotation, AnnotationType, HighlightColor } from "../../shared/types.js";
import { toFlatOffset } from "../../shared/types.js";
import { docHash } from "../annotations/doc-hash.js";
import { finiteRev } from "../annotations/schema.js";
import { getTombstones } from "../annotations/sync.js";
import { anchoredRange, describeRangeFailure, type RangeRead, rangeReader } from "../positions.js";
import { extractText } from "./document-model.js";

interface TutorialAnnotationDef {
  id: string;
  type: AnnotationType;
  /**
   * Who the seed is written as. Stated per seed, never derived from `type`:
   * highlights and notes are the user's own marks (ADR-027; `tandem_highlight`
   * is deprecated as "highlights are user-only"), so the highlight seed is the
   * user's too (#1725). Only the two comments are Claude's, and they are the
   * tutorial's review targets.
   */
  author: "user" | "claude";
  targetText: string;
  content: string;
  color?: HighlightColor;
  suggestedText?: string;
}

export const TUTORIAL_ANNOTATIONS: readonly TutorialAnnotationDef[] = [
  {
    id: `${TUTORIAL_ANNOTATION_PREFIX}highlight-1`,
    type: "highlight",
    author: "user",
    targetText: "highlight text and your AI sees it",
    content: "This is a highlight \u2014 it marks text for attention without suggesting changes.",
    color: "yellow",
  },
  {
    id: `${TUTORIAL_ANNOTATION_PREFIX}comment-1`,
    type: "comment",
    author: "claude",
    targetText: "edit this document at the same time",
    content: "Comments let you or your AI leave notes on specific text passages.",
  },
  {
    id: `${TUTORIAL_ANNOTATION_PREFIX}suggest-1`,
    type: "comment",
    author: "claude",
    targetText: "simplify onboarding",
    content: "More precise verb choice",
    suggestedText: "streamline onboarding",
  },
  {
    id: `${TUTORIAL_ANNOTATION_PREFIX}note-1`,
    type: "note",
    author: "user",
    targetText: "accept or dismiss",
    content:
      "Notes are personal \u2014 your AI won\u2019t act on them unless you convert them to comments.",
  },
];

/** `injectTutorialAnnotations`, on the sample welcome document only. */
export function injectTutorialSeedsIfWelcome(doc: Y.Doc, filePath: string): void {
  if (isWelcomeDocPath(filePath)) injectTutorialAnnotations(doc, filePath);
}

/** Whether `filePath` is the welcome document, the only one that carries tutorial seeds. */
export function isWelcomeDocPath(filePath: string): boolean {
  // Whole components, never a bare suffix (`mysample/welcome.md` is not it): this guards a write.
  return (
    path.basename(filePath) === "welcome.md" && path.basename(path.dirname(filePath)) === "sample"
  );
}

/**
 * Idempotent — skips a seed already in the Y.Map, and a seed the user deleted:
 * an id tombstoned in the ledger for `filePath` is not re-created (#1696). Call
 * after `wireAnnotationStore`, whose merge seeds that ledger from the envelope —
 * `map.has` alone reads a merged-away deletion as absence and re-mints it.
 *
 * The tombstone check relies on bulk clears (`clearDocMaps` in
 * `documents/populate.ts`, reached only by `evictPartialDocState` since #2269
 * stopped the reloads clearing the annotation map) running with the annotation
 * observer detached, since the observer tombstones deletes from every origin and
 * would otherwise suppress every seed a clear removed.
 *
 * A pending seed that points at other words than its own is put back on its
 * target text. An annotation file from before the anchor text was kept can hold
 * such seeds, counted in a welcome text that an update has since changed.
 *
 * A seed still in the map survives a reload (it is remapped like any record),
 * and on a file-backed document the post-reload merge then persists it as a
 * map-only record — so it is durable from then on, despite the `withInternal`
 * write below.
 *
 * Settings > Replay tutorial does not come through here: it resets Claude's seeds
 * past their tombstones with `resetTutorialAnnotations` (#2605). A `force` open is
 * an ordinary open here, so Claude's `tandem_open force` cannot overturn a
 * user's delete.
 */
export function injectTutorialAnnotations(doc: Y.Doc, filePath: string): void {
  const map = doc.getMap(Y_MAP_ANNOTATIONS);

  const fullText = extractText(doc);
  if (!fullText) {
    console.error("[tutorial] Y.Doc has no text content — cannot inject tutorial annotations");
    return;
  }

  const deleted = new Set(getTombstones(docHash(filePath)).map((t) => t.id));
  let injected = 0;
  const read = rangeReader(doc, fullText);
  withInternal(doc, () => {
    for (const def of TUTORIAL_ANNOTATIONS) {
      const stored = map.get(def.id);
      if (stored !== undefined) {
        const moved = isStraySeed(read, def, stored)
          ? reanchored(doc, def, stored as Annotation, fullText)
          : undefined;
        if (moved) map.set(def.id, moved);
        continue;
      }
      if (deleted.has(def.id)) continue;
      const annotation = mintSeed(doc, def, fullText, 1);
      if (annotation === undefined) continue;
      map.set(def.id, annotation);
      injected++;
    }
  });
  console.error(
    `[tutorial] Injected ${injected}/${TUTORIAL_ANNOTATIONS.length} tutorial annotations`,
  );
}

/**
 * A seed minted fresh from its definition: `pending`, anchored on `fullText`, at `rev`. Never
 * spread from a stored record, so nothing a resolution stamped (`resolvedBy`, `dismissReason`,
 * `acceptedReplyId`, `priorSuggestedText`) rides along. Undefined when its target text is
 * missing or cannot be anchored (logged).
 */
function mintSeed(
  doc: Y.Doc,
  def: TutorialAnnotationDef,
  fullText: string,
  rev: number,
): Annotation | undefined {
  const idx = fullText.indexOf(def.targetText);
  if (idx === -1) {
    console.error(`[tutorial] Target text "${def.targetText}" not found — skipping ${def.id}`);
    return undefined;
  }

  const result = anchoredRange(
    doc,
    toFlatOffset(idx),
    toFlatOffset(idx + def.targetText.length),
    def.targetText,
  );
  if (!result.ok) {
    console.error(
      `[tutorial] anchoredRange failed for "${def.targetText}" — skipping ${def.id}: ${describeRangeFailure(result)}`,
    );
    return undefined;
  }

  const annotation = {
    id: def.id,
    author: def.author,
    type: def.type,
    // Stated, not derived. A Claude seed is outbound, matching what
    // `mintAnnotation` stamps on every Claude-authored annotation
    // (`annotations/lifecycle.ts`): the comments are review targets
    // (`isReviewTarget` is `author !== "user"`) the user is invited to
    // accept or dismiss, and a stored audience is what `sanitize.ts` reads
    // first, so the seed does not lean on a type-keyed default two modules
    // away. A review target that read as private would have its accept or
    // dismiss withheld from Claude: the user clicks, the card animates
    // away, and Claude is never told.
    //
    // A user seed (the highlight and the note, #1725) is private: both are
    // the user's own marks, and sanitize's demote guard would force a
    // user-authored highlight or note to `private` on every read anyway
    // (emitting `audience-conflict-resolved` each time). Storing it private
    // here means the stored record and the read view agree. Being the
    // user's, the highlight is no review target, so it carries no
    // Accept/Dismiss and is withheld from Claude like any user highlight.
    audience: def.author === "user" ? ("private" as const) : ("outbound" as const),
    range: result.range,
    // Only attach a CRDT-anchored relRange when fully resolved. Matches
    // the reloadFromDisk pattern (documents/watcher.ts) — a partial anchor
    // leaks a half-resolved RelativePosition that downstream code would
    // re-anchor anyway via the lazy-attach path in refreshRange.
    ...(result.fullyAnchored ? { relRange: result.relRange } : {}),
    content: def.content,
    status: "pending" as const,
    timestamp: Date.now(),
    textSnapshot: def.targetText,
    rev,
    ...(def.color !== undefined ? { color: def.color } : {}),
    ...(def.suggestedText !== undefined ? { suggestedText: def.suggestedText } : {}),
  } as Annotation;

  return annotation;
}

/**
 * Settings > Replay tutorial's reset (#2605): after the route has put the original welcome text
 * back, Claude's seeds are minted fresh and `pending` again, so the checklist's review steps can
 * be done a second time. One the user accepted, dismissed or deleted comes back alike.
 *
 * - The user's own seeds (the note and the highlight, #1725) are re-minted only when gone: one
 *   still in the map may hold text the user wrote, which nothing else keeps (ADR-027).
 *
 * - The new `rev` is above both the stored record and any tombstone, so the next merge reads it
 *   as the newest record rather than restoring the resolved one or deleting it again (#1696).
 * - A record under a seed's key that is not that seed (another author or type: a browser can
 *   write any key) is left alone and logged; it is the user's.
 * - Replies are kept: they live in their own map, keyed by parent, and are not touched here.
 * - Written `withInternal`, like the injection: no event reaches Claude. That write is in
 *   `DURABLE_SKIP`, so the caller persists the envelope (`persistEnvelopeNow`), exactly as for a
 *   resurrected seed.
 *
 * Returns the ids it reset. A seed whose target text is missing is skipped (logged), so a caller
 * can tell a partial reset from a full one.
 */
export function resetTutorialAnnotations(doc: Y.Doc, filePath: string): string[] {
  const map = doc.getMap(Y_MAP_ANNOTATIONS);
  const fullText = extractText(doc);
  if (!fullText) {
    console.error("[tutorial] Y.Doc has no text content — cannot reset tutorial annotations");
    return [];
  }
  const deleted = new Map(getTombstones(docHash(filePath)).map((t) => [t.id, t]));
  const reset: string[] = [];
  withInternal(doc, () => {
    for (const def of TUTORIAL_ANNOTATIONS) {
      const stored: unknown = map.get(def.id);
      const action = resetAction(stored, def);
      if (action === "impostor") {
        console.error(`[tutorial] ${def.id} holds a record that is not the seed — left alone`);
        continue;
      }
      if (action === "keep") {
        // The user's own seed keeps what they made of it, but the text under it was just replaced
        // with the shipped text, so its range is re-anchored on that text: the reload's remap can
        // leave a kept offset beside it (seen on Windows, 2026-12-16).
        const moved = reanchored(doc, def, stored as Annotation, fullText);
        if (moved !== undefined) map.set(def.id, moved);
        continue;
      }
      const rev = Math.max(finiteRev(stored), finiteRev(deleted.get(def.id))) + 1;
      const annotation = mintSeed(doc, def, fullText, rev);
      if (annotation === undefined) continue;
      map.set(def.id, annotation);
      reset.push(def.id);
    }
  });
  console.error(`[tutorial] Reset ${reset.length}/${TUTORIAL_ANNOTATIONS.length} tutorial seeds`);
  return reset;
}

/** Is this the pending seed `def` describes, and is its text not where it points? */
function isStraySeed(read: RangeRead, def: TutorialAnnotationDef, stored: unknown): boolean {
  if (!isSeedRecord(stored, def)) return false;
  const seed = stored as Annotation;
  // One whose text was deleted stays where that was, whatever copies of it there are.
  if (seed.status !== "pending" || !seed.range || isDetached(seed)) return false;
  return read(seed).kind === "degraded";
}

/** A stored seed with its range (and anchor) moved onto its target text, or undefined. */
function reanchored(
  doc: Y.Doc,
  def: TutorialAnnotationDef,
  stored: Annotation,
  fullText: string,
): Annotation | undefined {
  const fresh = mintSeed(doc, def, fullText, finiteRev(stored) + 1);
  if (fresh === undefined) return undefined;
  const { relRange: _stale, ...rest } = stored;
  return {
    ...rest,
    range: fresh.range,
    ...(fresh.relRange !== undefined ? { relRange: fresh.relRange } : {}),
    textSnapshot: def.targetText,
    rev: fresh.rev,
  } as Annotation;
}

/**
 * What a replay does with the record under a seed's key. The user's own seeds (the note and the
 * highlight, #1725) are theirs to have rewritten, so one is brought back only when it is gone
 * (ADR-027; nothing else keeps that text). The one exception is a pre-#1725 install's Claude
 * highlight under the highlight seed's key: that is the legacy seed, re-minted as the user's.
 */
function resetAction(stored: unknown, def: TutorialAnnotationDef): "mint" | "keep" | "impostor" {
  if (stored === undefined) return "mint";
  if (def.author === "user" && def.type === "highlight" && isLegacyClaudeHighlight(stored)) {
    return "mint";
  }
  if (!isSeedRecord(stored, def)) return "impostor";
  return def.author === "user" ? "keep" : "mint";
}

function isLegacyClaudeHighlight(stored: unknown): boolean {
  return isSeedRecord(stored, { author: "claude", type: "highlight" } as TutorialAnnotationDef);
}

/** Whether a stored record is the seed `def` describes: same author and type. */
function isSeedRecord(stored: unknown, def: TutorialAnnotationDef): boolean {
  if (typeof stored !== "object" || stored === null) return false;
  // Sanitized, as every reader sees it: an older install's record may still carry a legacy type
  // (`suggestion`, `flag`) that sanitize normalizes only on read.
  let rec: Annotation;
  try {
    rec = sanitizeAnnotation(stored as RawAnnotation, () => {});
  } catch {
    return false;
  }
  return rec.author === def.author && rec.type === def.type;
}
