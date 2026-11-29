import type * as Y from "yjs";
import { Y_MAP_ANNOTATIONS } from "../../../shared/constants";
import { withBrowser } from "../../../shared/origins";
import { sanitizeAnnotation } from "../../../shared/sanitize";
import type { Annotation, HighlightColor } from "../../../shared/types";
import { generateAnnotationId } from "../../../shared/utils";

/**
 * Asks the server to remove highlights (`POST /api/remove-annotation` with
 * `highlightToggle: true`). `expectColor` is the color the toggle matched, so
 * the server keeps a record recolored in another window; the eraser omits it.
 * Resolves to the ids the server did NOT remove.
 */
export type RemoveHighlights = (ids: string[], expectColor?: HighlightColor) => Promise<string[]>;

/**
 * Keys whose removal request is in flight, per doc. Not reactive: only the
 * matching loops read it. Without it, a re-click inside one round trip would
 * match the still-present record again and toggle it off a second time instead
 * of adding the highlight the user asked for.
 */
const removalsInFlight = new WeakMap<Y.Doc, Set<string>>();

function inFlightFor(ydoc: Y.Doc, map: Y.Map<Annotation>): Set<string> {
  let keys = removalsInFlight.get(ydoc);
  if (!keys) {
    keys = new Set();
    removalsInFlight.set(ydoc, keys);
  }
  // Settled by the delete reaching this replica, not by the HTTP 200, which
  // can arrive before the WebSocket carries the delete here.
  for (const k of keys) if (!map.has(k)) keys.delete(k);
  return keys;
}

function requestRemoval(
  keys: Set<string>,
  ids: string[],
  remove: RemoveHighlights,
  expectColor?: HighlightColor,
): void {
  for (const id of ids) keys.add(id);
  const release = (kept: string[]) => {
    for (const id of kept) keys.delete(id);
  };
  remove(ids, expectColor).then(release, () => release(ids));
}

/** The toggle's guards, minus the color. */
function isToggleCandidate(ann: Annotation, range: { from: number; to: number }): boolean {
  return (
    ann.type === "highlight" &&
    ann.range.from === range.from &&
    ann.range.to === range.to &&
    ann.author === "user" &&
    ann.status === "pending" &&
    ann.content === ""
  );
}

// The writers below bind the map themselves: the client-writers scan
// (`annotation-write-arbiter-client-writers.test.ts`) only recognises a map
// bound in the same function as its `set`.
function addHighlight(
  ydoc: Y.Doc,
  range: { from: number; to: number },
  color: HighlightColor,
): "added" {
  const map = ydoc.getMap<Annotation>(Y_MAP_ANNOTATIONS);
  const id = generateAnnotationId();
  const annotation = {
    id,
    author: "user" as const,
    type: "highlight" as const,
    audience: "private" as const,
    range: { from: range.from, to: range.to },
    content: "",
    status: "pending" as const,
    timestamp: Date.now(),
    color,
  } as Annotation;
  // A browser-initiated user edit, so `withBrowser` (Critical Rule #2 /
  // ADR-031). The tag stays client-side; the server sees the `Connection`.
  withBrowser(ydoc, () => map.set(id, annotation));
  return "added";
}

/**
 * Recolor in place: the same key, so a concurrent server write is ordered by
 * the write arbiter (`color` is in its IDENTITY group) and a concurrent delete
 * still wins. `rev` is bumped so the envelope merge's pick-winner keeps it.
 */
function recolorHighlight(
  ydoc: Y.Doc,
  matchKey: string,
  range: { from: number; to: number },
  color: HighlightColor,
): "recolored" | "added" {
  const map = ydoc.getMap<Annotation>(Y_MAP_ANNOTATIONS);
  const key: string = matchKey;
  const current = map.get(key);
  if (!current) return addHighlight(ydoc, range, color);
  const ann = sanitizeAnnotation(current, (event) => console.warn("[sanitize]", event));
  withBrowser(ydoc, () =>
    map.set(key, {
      ...ann,
      color,
      timestamp: Date.now(),
      rev: (ann.rev ?? 0) + 1,
    } as Annotation),
  );
  return "recolored";
}

/**
 * Toggle highlight behavior for repeat clicks on the same text range.
 *
 * Match criterion (all five must hold for an existing annotation to be a candidate):
 *   - type === "highlight"
 *   - range.from === from && range.to === to  (flat-offset equality)
 *   - author === "user"
 *   - status === "pending"
 *   - content === ""
 *
 * If status or content guard fails, fall through to add — preserving reviewed /
 * user-edited state is intentional (user shouldn't lose accepted highlights on
 * an accidental re-click). A record whose removal is in flight is not a candidate.
 *
 * The shipped client never deletes from `Y_MAP_ANNOTATIONS` (#2553): a browser
 * delete that loses to a concurrent server write leaves no trace the server's
 * write arbiter can see. Toggle-off calls `remove`, and the server deletes.
 *
 * Returns:
 *   "added"     — no match found, new annotation inserted
 *   "removed"   — same-color match; its removal was requested from the server
 *   "recolored" — different-color match recolored in place
 */
export function toggleHighlight(
  ydoc: Y.Doc,
  range: { from: number; to: number },
  color: HighlightColor,
  remove: RemoveHighlights,
): "added" | "removed" | "recolored" {
  const map = ydoc.getMap<Annotation>(Y_MAP_ANNOTATIONS);
  const inFlight = inFlightFor(ydoc, map);

  for (const [key, ann] of map.entries()) {
    if (inFlight.has(key) || !isToggleCandidate(ann, range)) continue;
    if (ann.color !== color) return recolorHighlight(ydoc, key, range, color);
    requestRemoval(inFlight, [key], remove, color);
    return "removed";
  }
  return addHighlight(ydoc, range, color);
}

/**
 * Clear ALL user highlights on an exact range, regardless of color — the A8
 * "none" eraser swatch (one click, not a long-press / repeat-color toggle).
 *
 * Uses the same five-guard match as {@link toggleHighlight} *minus* the color
 * check, so it shares the preservation contract: accepted / dismissed
 * (status ≠ pending) and user-edited (content ≠ "") highlights are left
 * untouched. There is NO add-on-miss path — a miss returns "noop", never
 * inserts. Two matches can share a range (e.g. a stale duplicate), so every
 * match is sent to `remove`; the server deletes them (#2553).
 */
export function clearHighlight(
  ydoc: Y.Doc,
  range: { from: number; to: number },
  remove: RemoveHighlights,
): "removed" | "noop" {
  const map = ydoc.getMap<Annotation>(Y_MAP_ANNOTATIONS);
  const inFlight = inFlightFor(ydoc, map);
  const keys = [...map.entries()]
    .filter(([key, ann]) => !inFlight.has(key) && isToggleCandidate(ann, range))
    .map(([key]) => key);
  if (keys.length === 0) return "noop";
  requestRemoval(inFlight, keys, remove);
  return "removed";
}
