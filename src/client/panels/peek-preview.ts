import { type Annotation, isReviewTarget } from "../../shared/types";
import { sortAnnotationsByPosition } from "../hooks/useAnnotationOrder";
import { agentTintColor } from "../utils/agent-color";
import { getDisplayAuthor } from "./annotation-card-helpers";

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

// Type→token dot class for the right-rail preview. Maps the PRODUCTION
// annotation taxonomy (not the bundle's mock `suggest` type, which never
// exists at runtime): a Claude suggestion is a `comment` carrying
// `suggestedText`; highlights collapse to a single yellow stand-in; Word
// imports read as a distinct neutral dot so they aren't mistaken for the
// user's own marks. Presentation only — never reaches Claude (ADR-027 is a
// server→Claude boundary; these dots are DOM-only).
// Type-first, then author: a suggestion (Claude-only `comment` carrying
// `suggestedText`) must outrank the author check so it reads as "suggest", not
// "claude". The data model permits but the taxonomy forbids a user-authored
// suggestion (server validation is the real guard); were one to leak through,
// "suggest" is still the honest label for the data.
function peekKind(a: Annotation): string {
  if (a.type === "highlight") return "hl";
  if (a.type === "comment" && a.suggestedText != null) return "suggest";
  // The DISPLAY author (#1714): a promoted import keeps the import dot, so the
  // sliver agrees with the card it is previewing rather than contradicting it.
  // The sliver previews the rail it is hiding, so its dot must agree with the
  // card behind it — a promoted import keeps the import dot (#1714).
  const author = getDisplayAuthor(a);
  if (author === "claude") return "claude";
  if (author === "import") return "import";
  return "user";
}

/** The mark for one annotation: its kind, and the color of a named agent's own. */
export function peekMark(a: Annotation): { kind: string; tint: string | undefined } {
  const kind = peekKind(a);
  const tint = kind === "claude" ? agentTintColor(a.agentIdentity) : undefined;
  return { kind, tint: tint || undefined };
}
