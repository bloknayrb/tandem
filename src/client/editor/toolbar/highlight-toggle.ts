import type * as Y from "yjs";
import { Y_MAP_ANNOTATIONS } from "../../../shared/constants";
import { withBrowser } from "../../../shared/origins";
import { atMapKey, sanitizeAnnotation } from "../../../shared/sanitize";
import type { Annotation, HighlightColor } from "../../../shared/types";
import { generateAnnotationId } from "../../../shared/utils";

/**
 * Asks the server to remove highlights (`POST /api/remove-annotation` with
 * `highlightToggle: true`; `highlight-remover.ts`). `expectColor` is the color
 * the toggle matched, so the server keeps a record recolored in another window;
 * the eraser omits it. Resolves to the ids the server did NOT remove.
 */
export type RemoveHighlights = (ids: string[], expectColor?: HighlightColor) => Promise<string[]>;

/**
 * Removals in flight, per doc. Not reactive: only the matching loops read it.
 *
 * - `inFlight`: keys whose removal was requested. Without it, a re-click inside
 *   one round trip would match the still-present record again and toggle it
 *   off a second time instead of adding the highlight the user asked for.
 * - `readded`: an in-flight key -> the highlight a same-color re-click added
 *   over it. If that removal is then declined, the re-add duplicates the
 *   record that stayed, so it is removed too (through the same route).
 */
interface Removals {
  inFlight: Set<string>;
  readded: Map<string, string>;
}

const removalsByDoc = new WeakMap<Y.Doc, Removals>();

function removalsFor(ydoc: Y.Doc): Removals {
  let state = removalsByDoc.get(ydoc);
  if (!state) {
    state = { inFlight: new Set(), readded: new Map() };
    removalsByDoc.set(ydoc, state);
  }
  return state;
}

/**
 * Request the removal and hold `ids` in flight until each is settled: by its
 * delete reaching this replica (observed, so a key the server re-creates
 * before the next click is not stuck in flight), or by the server declining
 * it. Never by the HTTP 200, which can arrive before the WebSocket carries
 * the delete here.
 */
function requestRemoval(
  ydoc: Y.Doc,
  ids: string[],
  remove: RemoveHighlights,
  expectColor?: HighlightColor,
): void {
  const map = ydoc.getMap<Annotation>(Y_MAP_ANNOTATIONS);
  const state = removalsFor(ydoc);
  const pending = new Set(ids);
  for (const id of ids) state.inFlight.add(id);
  const settle = (id: string, removed: boolean) => {
    if (!pending.delete(id)) return;
    state.inFlight.delete(id);
    const readded = state.readded.get(id);
    state.readded.delete(id);
    if (pending.size === 0) map.unobserve(onChange);
    if (!removed && readded !== undefined) dropDuplicate(ydoc, id, readded, remove);
  };
  const onChange = (event: Y.YMapEvent<Annotation>) => {
    for (const key of event.keysChanged) if (!map.has(key)) settle(key, true);
  };
  map.observe(onChange);
  remove(ids, expectColor).then(
    (kept) => {
      for (const id of ids) {
        if (kept.includes(id)) settle(id, false);
        else if (!map.has(id)) settle(id, true);
        // Otherwise removed on the server, and the observer settles it on arrival.
      }
    },
    () => {
      for (const id of ids) settle(id, false);
    },
  );
}

/**
 * `kept`'s removal was declined. Remove `readded` (added by a same-color
 * re-click while that removal was in flight) only when it duplicates the record
 * that stayed: both still toggle candidates on the same range and color.
 */
function dropDuplicate(ydoc: Y.Doc, kept: string, readded: string, remove: RemoveHighlights): void {
  const map = ydoc.getMap<Annotation>(Y_MAP_ANNOTATIONS);
  const stayed = map.get(kept);
  const added = map.get(readded);
  if (!stayed || !added || removalsFor(ydoc).inFlight.has(readded)) return;
  if (!isToggleCandidate(stayed, added.range) || !isToggleCandidate(added, added.range)) return;
  if (stayed.type !== "highlight" || added.type !== "highlight") return;
  if (stayed.color !== added.color) return;
  requestRemoval(ydoc, [readded], remove, added.color);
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
): string {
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
  return id;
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
  if (!current) {
    addHighlight(ydoc, range, color);
    return "added";
  }
  // Identity is the map key, never the stored `id` (stamped after sanitize).
  const ann = atMapKey(
    key,
    sanitizeAnnotation(current, (e) => console.warn("[sanitize]", e)),
  );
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
 * an accidental re-click). A record whose removal is in flight is not a candidate:
 * a same-color re-click while it is in flight adds, and that re-add is removed
 * again if the server then declines the first removal (see `Removals`).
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
  const state = removalsFor(ydoc);
  let over: string | undefined;

  for (const [key, ann] of map.entries()) {
    if (!isToggleCandidate(ann, range)) continue;
    if (state.inFlight.has(key)) {
      if (ann.type === "highlight" && ann.color === color) over = key;
      continue;
    }
    if (ann.color !== color) return recolorHighlight(ydoc, key, range, color);
    requestRemoval(ydoc, [key], remove, color);
    return "removed";
  }
  const added = addHighlight(ydoc, range, color);
  if (over !== undefined) state.readded.set(over, added);
  return "added";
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
  const { inFlight } = removalsFor(ydoc);
  const keys = [...map.entries()]
    .filter(([key, ann]) => !inFlight.has(key) && isToggleCandidate(ann, range))
    .map(([key]) => key);
  if (keys.length === 0) return "noop";
  requestRemoval(ydoc, keys, remove);
  return "removed";
}
