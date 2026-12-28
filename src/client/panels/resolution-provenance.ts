/**
 * Pure helpers for what a resolution leaves on a record, split out of
 * `useAnnotationReview.svelte.ts` (file-size ratchet) so the auto-dismiss
 * extension can share them: every revert and every new resolution must strip
 * the provenance of the PREVIOUS one.
 */

import type { Annotation } from "../../shared/types";

/**
 * The record to write when a resolution is rolled back or undone.
 *
 * **`resolvedBy` must not outlive the resolution it describes (#1770).** It
 * names who performed THIS resolution, and `sanitizeAnnotation` carries the
 * stored value through — so a plain `{ ...ann, status: "pending" }` revert
 * leaves `resolvedBy: "claude"` on a record the USER then re-resolves, and
 * the inbox's `userResponses` bucket (`inbox/annotations.ts`) excludes `resolvedBy === "claude"`,
 * so the user's own accept is reported to nobody, forever.
 *
 * Reachable, not theoretical: a user Accept concurrent with a Claude
 * `tandem_resolveAnnotation` dismiss on the same pending record. The client
 * passes its own pending gate before Claude's write lands, Claude's write wins
 * the Y.Map tie, and the id is in `recentlyResolved` — so Undo is offered on a
 * record already stamped `claude`.
 */
export function revertedToPending(ann: Annotation): Annotation {
  return { ...withoutResolutionProvenance(ann), status: "pending" };
}

/**
 * #2360: `ann` minus everything that describes a PAST resolution —
 * `resolvedBy` (#1770), `dismissReason` (auto-dismiss on deleted text) and the
 * reply-accept provenance. Every revert and every
 * accept write goes through it, so provenance only ever describes the
 * acceptance it was written with: a stale `acceptedReplyId` riding into a
 * later accept of the parent's own proposal would make Undo "restore" a prior
 * from an unrelated accept.
 */
export function withoutResolutionProvenance(ann: Annotation): Annotation {
  const {
    resolvedBy: _resolvedBy,
    dismissReason: _dismissReason,
    acceptedReplyId: _acceptedReplyId,
    priorSuggestedText: _priorSuggestedText,
    ...rest
  } = ann;
  return rest as Annotation;
}

/**
 * #2360: put back what a reply accept overwrote in the parent's
 * `suggestedText` — the parent's own proposal, or nothing. Without it the
 * parent keeps the reply's text after Undo: on a user's own comment, Claude's
 * rewrite stored as though the user had proposed it. Undo's job ALONE, and
 * applied only after undo's span compare, which reads the applied text off
 * `suggestedText`. (The accept failure arm also reverts, but on a record that
 * was never accepted.)
 */
export function restoredFromReplyAccept(ann: Annotation): Annotation {
  // Only an ACCEPTED record's provenance describes a rewrite to undo; on a
  // dismissed one it can only be a leftover.
  if (ann.status !== "accepted" || ann.acceptedReplyId === undefined) return ann;
  // Only an explicit `null` means "the parent had no proposal". An absent
  // prior (a writer that set the id alone, or a bad-typed value sanitize
  // dropped) says nothing, and reading it as `null` would delete a Claude
  // parent's own suggestion; keep the applied text, the pre-#2360 outcome.
  if (ann.priorSuggestedText === undefined) return ann;
  const { suggestedText: _applied, ...rest } = ann;
  return typeof ann.priorSuggestedText === "string"
    ? ({ ...rest, suggestedText: ann.priorSuggestedText } as Annotation)
    : (rest as Annotation);
}
