/**
 * Margin-view side assignment (the C3 side-split, extracted as pure predicates).
 *
 * Two consumers must agree on which side an annotation belongs to, or they
 * drift:
 *  - App.svelte's `marginNotes` / `marginComments` render arrays, and
 *  - `EditorStageModel`'s per-side presence-collapse booleans
 *    (`getLeftHasPending` / `getRightHasPending`).
 * Sharing one predicate (not one array) is what keeps them in lockstep — and is
 * required for loop-freedom: the presence booleans MUST read the UNGATED
 * annotation source through these predicates, never the `effectivelyOn`-gated
 * render arrays (which would close a `$derived` cycle). See stage-c1 plan
 * [MF-11].
 *
 * Side assignment (fixed, never swapped — ADR-027 / C3 lock):
 *  - RIGHT = outbound comments + imported comments
 *    (`author === "import" || type === "comment"`).
 *  - LEFT  = the user's own private notes (every other `type === "note"`).
 *  - `highlight` is inline (not margin-rendered) → neither side, unless it was
 *    imported (only an old stored record can be), which goes RIGHT like any import.
 */
import type { Annotation } from "../../shared/types";

/**
 * The one side `a` renders on, or null. One answer per annotation, so no card
 * can be drawn on both sides: a `.pmd` file's own comments are `import` AND
 * `note`, and matched two separate predicates.
 *
 * The author is tested first, and deliberately NOT through `getDisplayAuthor`
 * (#1714): `promotedAnnotation` retypes `note -> comment` in the same write that
 * rewrites the author, so a promoted record goes right as a comment.
 */
export function marginSide(a: Pick<Annotation, "author" | "type">): "left" | "right" | null {
  if (a.author === "import" || a.type === "comment") return "right";
  return a.type === "note" ? "left" : null;
}

/** True when `a` renders in the LEFT margin (the user's own notes). */
export function isLeftMarginAnnotation(a: Annotation): boolean {
  return marginSide(a) === "left";
}

/** True when `a` renders in the RIGHT margin (outbound comments + imports). */
export function isRightMarginAnnotation(a: Annotation): boolean {
  return marginSide(a) === "right";
}
