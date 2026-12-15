/**
 * ADR-027's two write-side privacy guards, split out of `lifecycle.ts` for
 * the file-size ratchet. `lifecycle.ts` is their only importer: every
 * Claude-facing write family applies them there, after `sanitizeAnnotation`.
 */

import type { Annotation } from "../../shared/types.js";
import { isClaudeFacing } from "./projection.js";

/**
 * ADR-027's write-side privacy predicate (#1803): a note, or a comment whose
 * stored `audience` is not `outbound` — the write twin of #1619's read filter.
 *
 * Spelled exactly as the reply guard already spelled it, and used at all FOUR
 * Claude-facing write families (resolve, edit, reply, remove), which until #1803
 * disagreed: a stored `{comment, audience: "private"}` record (reachable by a
 * legacy envelope or a stale-tab merge, and NOT healed by `sanitizeAnnotation`,
 * which derives an audience only when none is stored) was something Claude could
 * not reply to but could edit, resolve and remove.
 *
 * Highlights are deliberately NOT here: on EDIT and REPLY they fall to their own
 * arms (`not-repliable`, `invalid-suggestion-target`), which carry the real
 * parent type. Widening this to `audience !== "outbound"` over every type would
 * swallow them and answer `invalid-note` instead — a refusal naming a rule that
 * has nothing to do with the case. Resolve and remove have no such arm, which is
 * what {@link isWithheldFromClaude} exists for.
 *
 * Imported by `lifecycle.ts` ONLY (split out of it for the file-size ratchet;
 * keep it that way). No route or MCP module imports it, so
 * `annotation-remove-seam.test.ts` and `annotation-reply-seam.test.ts` keep
 * their importer sets. It must NOT be added to `addUserReply` or
 * `removeAnnotationRecord`: the user replying in, or archiving, their own
 * private thread is what #1000/#1680 permit.
 */
export function isPrivateForClaude(ann: Annotation): boolean {
  return ann.type === "note" || (ann.type === "comment" && ann.audience !== "outbound");
}

/**
 * The RESOLVE and REMOVE half of the same rule, and it is the READ filter's own
 * predicate rather than the one above (#1803 residual, closed in review).
 *
 * `isPrivateForClaude` leaves highlights to a per-family arm, which edit and
 * reply both have and resolve and remove both LACK. So after #1619 made a user's
 * private highlight unreadable on every Claude-facing surface,
 * `tandem_resolveAnnotation` could still flip one (stamping `resolvedBy:
 * "claude"` on the user's own markup) and `tandem_removeAnnotation` could still
 * delete it — a record three tools disagreed about. **A read filter is not a
 * write guard** is exactly the lesson #1680 recorded; this is its highlight
 * instance.
 *
 * `!isClaudeFacing` is a strict widening of `isPrivateForClaude`: identical on
 * notes and comments, and additionally refusing a highlight whose audience is
 * not `outbound` — which every user highlight is, since `sanitizeAnnotation`
 * demotes user-authored note/highlight/flag. Claude cannot MINT a highlight
 * (it has no highlight-creating tool), so nothing Claude authored is lost to
 * this.
 *
 * Imported by `lifecycle.ts` only, for the same reason as its sibling.
 * `isClaudeFacing` is a type-and-audience predicate over a plain record, so
 * importing it here adds no cycle (`projection.ts` imports only `shared/`).
 */
export function isWithheldFromClaude(ann: Annotation): boolean {
  return !isClaudeFacing(ann);
}
