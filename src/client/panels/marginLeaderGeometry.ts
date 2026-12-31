/**
 * Cubic-bezier leader geometry for margin-view annotation connectors.
 *
 * Endpoints + control-point placement match `MarginFrame.svelte` from the C4
 * design bundle: horizontal tangents at both endpoints, both control points set
 * a proportional `SETTLE_K` (0.62) of the horizontal span inward — a symmetric
 * "settle" lay-in that stays smooth even at large vertical deltas
 * (collision-pushed bubbles).
 *
 * The curve runs from just outside the text's edge to the margin column's near
 * edge. Before it a level part may run under the anchored row (`fromX`), in the
 * same path, so that a line has one thickness from end to end. The anchor dot sits
 * where the line begins.
 *
 * Sibling pattern matches `marginCollision.ts` — pure module, importable from
 * both `.svelte` template and vitest.
 */

import type { AgentIdentity, Annotation } from "../../shared/types.js";
import { agentColor } from "../utils/agent-color.js";

export interface LeaderEndpoints {
  /** SVG-local X at the text-edge endpoint (= dot center X). */
  readonly startX: number;
  /** SVG-local Y at the text-edge endpoint (= dot center Y): just under the anchored row. */
  readonly startY: number;
  /** Where a level part under the text begins, before the curve: the words, or the
   *  end of their row. */
  readonly fromX?: number;
  /** SVG-local Y at `fromX`, when the line comes off an underline above it. */
  readonly fromY?: number;
  /** SVG-local X at the bubble-edge endpoint. */
  readonly endX: number;
  /** SVG-local Y at the bubble-edge endpoint (= just under the card's title row). */
  readonly endY: number;
}

/** Horizontal-tangent tension for the "settle" leader (bundle MarginFrame.svelte:30). */
const SETTLE_K = 0.62;

/** How far a line takes to come down from the underline it starts at: a space's width or so. */
const DROP_PX = 7;

/**
 * Build the SVG path `d` attribute for one bezier "settle" leader. Mirrors the
 * bundle's `settlePath` (MarginFrame.svelte:43-49): both control points sit a
 * proportional `SETTLE_K` of the horizontal span inward, sharing the endpoint Y,
 * so the curve leaves the anchor and meets the card both horizontally with one
 * gentle symmetric bend between — the "settle" lay-in that replaced the old
 * fixed 10/8px asymmetric offsets (C4 canon decision 1, #798).
 *
 * Side-agnostic: `dx = endX − startX` is naturally signed (right-side bubble →
 * dx > 0, left-side → dx < 0), so the control points mirror without a `side`
 * flag. Because `SETTLE_K > 0.5` the control points cross in X — this is the
 * intended settle shape, and X(t) stays strictly monotonic (no kink). Degrades
 * to a clean horizontal line when the card is level with its anchor (all Y
 * equal) and to a vertical line when the columns share an X (dx = 0).
 *
 * Coordinate values are rounded to 1 decimal (`toFixed(1)`) — stable across
 * float-arithmetic jitter for snapshot tests. Comma-separated, matching the
 * production format (NOT the bundle's space separators).
 */
export function bezierLeaderPath(e: LeaderEndpoints): string {
  const dx = e.endX - e.startX;
  const cx1 = e.startX + dx * SETTLE_K;
  const cx2 = e.endX - dx * SETTLE_K;
  return (
    levelPart(e) +
    `C ${cx1.toFixed(1)},${e.startY.toFixed(1)} ` +
    `${cx2.toFixed(1)},${e.endY.toFixed(1)} ` +
    `${e.endX.toFixed(1)},${e.endY.toFixed(1)}`
  );
}

/** Past this the card and its words are rarely on screen together. */
const FAR_PX = 600;

/** How far such a line sets out toward its card: past the dot, and short of the cards. */
const STUB_PX = 10;

/**
 * The same line at rest. Where crowding has pushed the card far from its words, only
 * the part beside the text and a first step toward the card: a hundred comments' curves would stand on top of each
 * other in the gap, as one thick stripe that leads to no card in sight.
 */
export function restingLeaderPath(e: LeaderEndpoints): string {
  if (Math.abs(e.endY - e.startY) <= FAR_PX) return bezierLeaderPath(e);
  const stubX = e.startX + Math.sign(e.endX - e.startX) * STUB_PX;
  return `${levelPart(e)}L ${stubX.toFixed(1)},${e.startY.toFixed(1)}`;
}

/** From where the line begins to where it bends, in the same path. */
function levelPart({ startX, startY, fromX = startX, fromY = startY }: LeaderEndpoints): string {
  const at = (x: number, y: number) => `${x.toFixed(1)},${y.toFixed(1)}`;
  const begin = `M ${at(fromX, fromY)} `;
  if (fromX === startX) return begin;
  const room = startX - fromX;
  const drop = Math.sign(room) * Math.min(DROP_PX, Math.abs(room));
  const half = fromX + drop / 2;
  const down =
    fromY === startY ? "" : `C ${at(half, fromY)} ${at(half, startY)} ${at(fromX + drop, startY)} `;
  return `${begin}${down}L ${at(startX, startY)} `;
}

function assertNever(value: never): never {
  throw new Error(`unhandled annotation author: ${String(value)}`);
}

/**
 * Per-annotation stroke + dot color, keyed on annotation `author`. Matches
 * `MarginFrame.svelte:135-137`. Imports get the neutral fg-subtle tone so a
 * Word-comment-derived annotation reads distinct from a Claude comment at a
 * glance. Returned strings are CSS `color` values (custom-property refs),
 * used directly on `stroke` / `fill` attributes.
 *
 * The `default` branch is unreachable under TS; `assertNever` exists so a
 * future fourth `Annotation.author` value breaks the build rather than
 * silently bucketing into the import treatment (which would be the wrong
 * default for whatever the new value would mean).
 *
 * `agentIdentity` (#1123 M4) is REQUIRED — not optional — so a call site that
 * forgets to thread it fails typecheck rather than silently reverting the claude
 * branch to the generic token. Pass `undefined` for the no-identity case;
 * `agentColor(undefined)` returns the exact `var(--tandem-author-claude)` token,
 * keeping Claude's own leader unchanged.
 */
export function leaderColorForAuthor(
  author: Annotation["author"],
  agentIdentity: AgentIdentity | undefined,
): string {
  switch (author) {
    case "claude":
      return agentColor(agentIdentity);
    case "user":
      return "var(--tandem-author-user)";
    case "import":
      return "var(--tandem-fg-subtle)";
    default:
      return assertNever(author);
  }
}
