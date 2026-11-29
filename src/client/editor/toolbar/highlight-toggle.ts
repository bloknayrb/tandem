import type * as Y from "yjs";
import { Y_MAP_ANNOTATIONS } from "../../../shared/constants";
import { withBrowser } from "../../../shared/origins";
import { atMapKey, sanitizeAnnotation } from "../../../shared/sanitize";
import type { Annotation, HighlightColor } from "../../../shared/types";
import { generateAnnotationId } from "../../../shared/utils";

/**
 * Why a removal was declined: `changed` when the server's copy no longer
 * matched (edited or recolored in another window); `kept` for anything else
 * (absent while this window still holds it, no document, a failed request).
 */
export type Decline = "changed" | "kept";

/**
 * Asks the server to remove highlights (`POST /api/remove-annotation` with
 * `highlightToggle: true`; `highlight-remover.ts`). `expectColor` is the color
 * the toggle matched, so the server keeps a record recolored in another window;
 * the eraser omits it. Resolves to the ids the server did NOT remove, each with
 * why; an id absent from the result was removed.
 */
export type RemoveHighlights = (
  ids: string[],
  expectColor?: HighlightColor,
) => Promise<Record<string, Decline>>;

/** After the server reports a removal, the longest a key waits for the delete to arrive here. */
const DELETE_ARRIVAL_BACKSTOP_MS = 10_000;

/**
 * Removals in flight, per doc. Not reactive: only the matching loops read it.
 *
 * Without it, a re-click inside one round trip would match the still-present
 * record again and toggle it off a second time instead of doing what the user
 * asked for. The state machine, per key (`requestRemoval`):
 *
 *   idle --click / eraser--> REQUESTED   (the key's Y item at that moment is kept)
 *   REQUESTED --remove() names it, or rejects--> idle      (declined: reconcile below)
 *   REQUESTED --the key leaves this map------------> idle  (removed)
 *   REQUESTED --remove() omits it------------------> idle  if the request-time item is
 *                                                    already deleted, else ARRIVING
 *   ARRIVING  --the request-time item is deleted---> idle  (removed; observed, which also
 *                                                    covers a delete and a server re-create
 *                                                    of the same key in one update)
 *   ARRIVING  --DELETE_ARRIVAL_BACKSTOP_MS---------> idle  (backstop)
 *
 * Settling never fires on the HTTP 200 alone: it can arrive before the
 * WebSocket carries the delete here. `readded` maps a REQUESTED/ARRIVING key to
 * the highlight a re-click (any color) added over it while it was in flight. A
 * `kept` decline then leaves one highlight in the user's latest color: the
 * stayed record is recolored to the re-add's color if they differ, and the
 * re-add is removed through the same route (`reconcileReadd`). A `changed`
 * decline reconciles nothing: this window's copy of the stayed record may be
 * stale, so comparing against it could delete the user's re-add wrongly.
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

/** Request the removal of `ids` and hold them in flight until settled (see `Removals`). */
function requestRemoval(
  ydoc: Y.Doc,
  ids: string[],
  remove: RemoveHighlights,
  expectColor?: HighlightColor,
): void {
  const map = ydoc.getMap<Annotation>(Y_MAP_ANNOTATIONS);
  const state = removalsFor(ydoc);
  // The Y item each key holds now; a delete of it (even with a re-create of
  // the key in the same update) is the removal arriving.
  const items = new Map(ids.map((id) => [id, map._map.get(id)]));
  const arriving = new Set<string>();
  const pending = new Set(ids);
  for (const id of ids) state.inFlight.add(id);
  const settle = (id: string, outcome: Decline | "removed") => {
    if (!pending.delete(id)) return;
    state.inFlight.delete(id);
    const readded = state.readded.get(id);
    state.readded.delete(id);
    if (pending.size === 0) map.unobserve(onChange);
    if (outcome === "kept" && readded !== undefined) reconcileReadd(ydoc, id, readded, remove);
  };
  const arrived = (id: string) => !map.has(id) || (items.get(id)?.deleted ?? true);
  const onChange = (event: Y.YMapEvent<Annotation>) => {
    for (const key of event.keysChanged) {
      if (pending.has(key) && (!map.has(key) || (arriving.has(key) && arrived(key)))) {
        settle(key, "removed");
      }
    }
  };
  map.observe(onChange);
  remove(ids, expectColor).then(
    (declined) => {
      for (const id of ids) {
        const reason = declined[id];
        if (reason !== undefined) settle(id, reason);
        else if (arrived(id)) settle(id, "removed");
        else arriving.add(id);
      }
      if (arriving.size > 0) {
        setTimeout(() => {
          for (const id of arriving) settle(id, "removed");
        }, DELETE_ARRIVAL_BACKSTOP_MS);
      }
    },
    () => {
      for (const id of ids) settle(id, "kept");
    },
  );
}

/** `key`'s record, sanitized and stamped with its key (identity is the key). */
function readRecord(map: Y.Map<Annotation>, key: string): Annotation | undefined {
  const raw = map.get(key);
  if (raw === undefined) return undefined;
  return atMapKey(
    key,
    sanitizeAnnotation(raw, () => {}),
  );
}

/** Every record that passes the toggle's guards on `range`, minus the color. */
function candidates(map: Y.Map<Annotation>, range: { from: number; to: number }): Annotation[] {
  const out: Annotation[] = [];
  map.forEach((_value, key) => {
    const ann = readRecord(map, key);
    if (ann && isToggleCandidate(ann, range)) out.push(ann);
  });
  return out;
}

/**
 * `kept`'s removal was declined (not `changed`), and `readded` was added over
 * it by a re-click while it was in flight. When both are still toggle
 * candidates on one range, end with one highlight in the re-add's color (the
 * user's latest): recolor the stayed record if the colors differ, then remove
 * the re-add. Removing the re-add rather than the stayed record reuses the
 * same-color path, and asks again for nothing the server has just declined.
 */
function reconcileReadd(
  ydoc: Y.Doc,
  kept: string,
  readded: string,
  remove: RemoveHighlights,
): void {
  const map = ydoc.getMap<Annotation>(Y_MAP_ANNOTATIONS);
  const stayed = readRecord(map, kept);
  const added = readRecord(map, readded);
  if (!stayed || !added || removalsFor(ydoc).inFlight.has(readded)) return;
  if (!isToggleCandidate(stayed, added.range) || !isToggleCandidate(added, added.range)) return;
  if (!added.color) return;
  if (stayed.color !== added.color) recolorHighlight(ydoc, kept, added.range, added.color);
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
 * a re-click of any color while it is in flight adds, and if the server then
 * declines that removal the range is reconciled to one highlight (`Removals`).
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

  for (const ann of candidates(map, range)) {
    if (state.inFlight.has(ann.id)) {
      over = ann.id;
      continue;
    }
    if (ann.color !== color) return recolorHighlight(ydoc, ann.id, range, color);
    requestRemoval(ydoc, [ann.id], remove, color);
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
  const keys = candidates(map, range)
    .map((ann) => ann.id)
    .filter((key) => !inFlight.has(key));
  if (keys.length === 0) return "noop";
  requestRemoval(ydoc, keys, remove);
  return "removed";
}
