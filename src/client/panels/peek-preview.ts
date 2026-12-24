import { type Annotation, isReviewTarget } from "../../shared/types";
import { sortAnnotationsByPosition } from "../hooks/useAnnotationOrder";

/** What a collapsed rail's 14px strip shows of the panel behind it (#832). */

/** More marks than this no longer read as a preview, and the strip clips them. */
export const MAX_PEEK_MARKS = 12;

export interface OutlineTick {
  /** Only three tick widths exist; deeper levels share h3's. */
  width: "h1" | "h2" | "h3";
  /** The section being read is this tick's. */
  active: boolean;
}

function tickWidth(level: number): OutlineTick["width"] {
  if (level <= 1) return "h1";
  return level === 2 ? "h2" : "h3";
}

/**
 * One tick per heading, or in a longer outline one per even slice of it, drawn
 * at the slice's highest level, so the strip covers the whole document.
 */
export function outlineTicks(levels: readonly number[], activeIndex = -1): OutlineTick[] {
  const count = Math.min(levels.length, MAX_PEEK_MARKS);
  return Array.from({ length: count }, (_, i) => {
    const from = Math.floor((i * levels.length) / count);
    const to = Math.floor(((i + 1) * levels.length) / count);
    return {
      width: tickWidth(Math.min(...levels.slice(from, to))),
      active: activeIndex >= from && activeIndex < to,
    };
  });
}

/**
 * The open conversations, in document order. The user's own highlights and
 * notes are "pending" for good and wait for nobody, so they get no dot.
 */
export function openPeekComments(annotations: readonly Annotation[]): Annotation[] {
  return sortAnnotationsByPosition(
    annotations.filter(
      (a) => a.status === "pending" && (a.type === "comment" || isReviewTarget(a)),
    ),
  );
}
