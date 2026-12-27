/**
 * Whether an annotation's replacement can still be applied where it points.
 * Moved out of `useAnnotationReview.svelte.ts` (which is at its size ceiling);
 * the hook's Accept and the panels' "target lost" verdict both read it.
 */

import type { Node as PmNode } from "@tiptap/pm/model";
import type * as Y from "yjs";
import type { PmRangeResult } from "../../shared/positions/index";
import { snapshotContradicts } from "../../shared/snapshot";
import type { Annotation } from "../../shared/types";
import {
  annotationToPmRange,
  flatTextForPmRange,
  type PmAnchorLookup,
  pmAnchorLookup,
} from "../positions";
import { isUnverifiableTarget } from "./annotation-context-menu";

export type SuggestionTargetCheck =
  | { kind: "unresolvable" }
  | { kind: "unverifiable" | "unverified" | "contradicted" | "ok"; resolved: PmRangeResult };

/**
 * What a suggestion's target reads as, against the document as it is now.
 *
 * The ONE check behind both sides of #1632: `applySuggestion` refuses on it at
 * click time, and `isTargetLost` asks it at render time so the card can disable
 * Accept before the click. Two copies would be two answers to "will Accept
 * work?". {@link isTargetRefused} is the one reading of the answer.
 *
 * Deliberately blind to `suggestedText`: a reply's proposal rewrites the
 * PARENT's range against the parent's snapshot, so a parent with no
 * `suggestedText` of its own still needs a verdict. `applySuggestion` keeps its
 * own `suggestedText` guard.
 *
 * `lookup` is one `pmAnchorLookup` for a pass over many records against one
 * document. `flat` is `pmDocFlatText(pmDoc)`, passed when checking many records against
 * one document.
 *
 * **`unverifiable` (#2360)** is a USER comment whose rewrite could not be
 * checked or could not be undone: no `textSnapshot`, or a truncated one. A
 * browser-made comment never has a snapshot, and the only thing that rewrites
 * its range is a Claude reply rewrite — which then has nothing to verify the
 * target against (the probe in `reply-rewrite-user-card.test.ts` overwrote a
 * shifted span) and nothing for Undo to put back (undo restores from the
 * snapshot, and declines a truncated one permanently). Its anchor is no help:
 * the server's lazy attach mints a `relRange` over the stored flat range on
 * Claude's first read, and with no snapshot to gate on it mints over whatever
 * the stale offsets cover by then. A Claude record with no snapshot stays
 * `unverified` — legacy, applied unchecked by a recorded decision (see
 * `applySuggestion`).
 */
export function checkSuggestionTarget(
  ann: Annotation,
  pmDoc: PmNode,
  ydoc: Y.Doc | null,
  flat?: string,
  lookup?: PmAnchorLookup,
): SuggestionTargetCheck {
  const resolved = annotationToPmRange(ann, pmDoc, ydoc, lookup);
  if (!resolved) return { kind: "unresolvable" };
  if (isUnverifiableTarget(ann)) return { kind: "unverifiable", resolved };
  if (ann.textSnapshot === undefined) return { kind: "unverified", resolved };
  const actual = flatTextForPmRange(pmDoc, resolved.from, resolved.to, flat);
  return { kind: snapshotContradicts(ann, actual) ? "contradicted" : "ok", resolved };
}

/** The target alone makes Accept fail. `unverified` (legacy, no snapshot) applies. */
export const isTargetRefused = (check: SuggestionTargetCheck): boolean =>
  check.kind === "unresolvable" || check.kind === "contradicted" || check.kind === "unverifiable";

/** One shared lookup for a pass that checks many records against one document. */
export const targetLookup = (ydoc: Y.Doc | null, pmDoc: PmNode): PmAnchorLookup | undefined =>
  ydoc ? pmAnchorLookup(ydoc, pmDoc) : undefined;
