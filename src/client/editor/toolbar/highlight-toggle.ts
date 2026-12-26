import type * as Y from "yjs";
import { Y_MAP_ANNOTATIONS } from "../../../shared/constants";
import { withBrowser } from "../../../shared/origins";
import { atMapKey, sanitizeAnnotation } from "../../../shared/sanitize";
import type { Annotation, HighlightColor } from "../../../shared/types";
import { generateAnnotationId } from "../../../shared/utils";
import { anchoredFields } from "../../positions";

/**
 * Why a highlight was not removed. `changed`: the server's copy no longer
 * matched (edited or recolored in another window). `kept`: a definite answer
 * that leaves the record present (no document, a reason this client does not
 * know, or still absent on the server after the retry). `unknown`: no answer
 * (a timeout, a network error or a non-2xx), so it may or may not be gone.
 */
export type Decline = "changed" | "kept" | "unknown";

/**
 * Asks the server to remove highlights (`POST /api/remove-annotation` with
 * `highlightToggle: true`; `highlight-remover.ts`). `expectColor` is the color
 * the toggle matched, so the server keeps a record recolored in another window;
 * the eraser omits it. Resolves to the ids the server did NOT remove, each with
 * why; an id absent from the result was removed. `reportUnconfirmed` tells the
 * user a reported removal never reached this window (the toggle's backstop),
 * through the remover's unknown-outcome notice.
 */
export type RemoveHighlights = ((
  ids: string[],
  expectColor?: HighlightColor,
) => Promise<Record<string, Decline>>) & { reportUnconfirmed?: () => void };

/** After the server reports a removal, the longest a key waits for the delete to arrive here. */
const DELETE_ARRIVAL_BACKSTOP_MS = 10_000;

/**
 * Keys whose removal is in flight, per doc. Not reactive: only the matching
 * loops read it. A toolbar click (toggle or eraser) does nothing for a key in
 * this set: no add, no recolor, no second removal (#2553). If any toggle
 * candidate on the range is in the set, the whole toggle click is a no-op; the
 * eraser still acts on the candidates that are not.
 *
 * A key leaves the set only when:
 *   - this window's map no longer has it (seen by an observer, or checked when
 *     the answer arrives). Never the request-time Y item's `deleted` flag: a
 *     replacing `set` on the key (a server re-anchor, an arbiter repair, a
 *     recolor elsewhere) deletes that item while the record stays;
 *   - the remover declines it (`changed`, `kept`, `unknown`) or rejects. The
 *     record may still be here, so the next click acts on it again, and
 *     nothing is reconciled;
 *   - the server reported it removed but the delete has not reached this
 *     window within DELETE_ARRIVAL_BACKSTOP_MS, so a key is never held forever.
 *     That release is an unknown outcome, so the user is told (`reportUnconfirmed`).
 */
const inFlightByDoc = new WeakMap<Y.Doc, Set<string>>();

function inFlightFor(ydoc: Y.Doc): Set<string> {
  let keys = inFlightByDoc.get(ydoc);
  if (!keys) {
    keys = new Set();
    inFlightByDoc.set(ydoc, keys);
  }
  return keys;
}

/** Request the removal of `ids` and hold them in flight until released (see `inFlightByDoc`). */
function requestRemoval(
  ydoc: Y.Doc,
  ids: string[],
  remove: RemoveHighlights,
  expectColor?: HighlightColor,
): void {
  const map = ydoc.getMap<Annotation>(Y_MAP_ANNOTATIONS);
  const inFlight = inFlightFor(ydoc);
  const pending = new Set(ids);
  let backstop: ReturnType<typeof setTimeout> | undefined;
  for (const id of ids) inFlight.add(id);
  const release = (id: string) => {
    if (!pending.delete(id)) return;
    inFlight.delete(id);
    if (pending.size > 0) return;
    map.unobserve(onChange);
    clearTimeout(backstop);
  };
  const onChange = (event: Y.YMapEvent<Annotation>) => {
    for (const key of event.keysChanged) if (!map.has(key)) release(key);
  };
  map.observe(onChange);
  remove(ids, expectColor).then(
    (declined) => {
      for (const id of ids) if (declined[id] !== undefined || !map.has(id)) release(id);
      if (pending.size > 0) {
        backstop = setTimeout(() => {
          for (const id of [...pending]) release(id);
          remove.reportUnconfirmed?.();
        }, DELETE_ARRIVAL_BACKSTOP_MS);
      }
    },
    () => {
      for (const id of ids) release(id);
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
): void {
  const map = ydoc.getMap<Annotation>(Y_MAP_ANNOTATIONS);
  const id = generateAnnotationId();
  const annotation = {
    id,
    author: "user" as const,
    type: "highlight" as const,
    audience: "private" as const,
    ...anchoredFields(ydoc, range.from, range.to),
    content: "",
    status: "pending" as const,
    timestamp: Date.now(),
    color,
  } as Annotation;
  // A browser-initiated user edit, so `withBrowser` (Critical Rule #2 /
  // ADR-031). The tag stays client-side; the server sees only the connection.
  withBrowser(ydoc, () => map.set(id, annotation));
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
 * an accidental re-click). If any candidate's removal is in flight, the click
 * does nothing at all (`inFlightByDoc`).
 *
 * The shipped client never deletes from `Y_MAP_ANNOTATIONS` (#2553): a browser
 * delete that loses to a concurrent server write leaves no trace the server's
 * write arbiter can see. Toggle-off calls `remove`, and the server deletes.
 *
 * Returns:
 *   "added"     — no match found, new annotation inserted
 *   "removed"   — same-color match; its removal was requested from the server
 *   "recolored" — different-color match recolored in place
 *   "noop"      — a match's removal is in flight; nothing was done
 */
export function toggleHighlight(
  ydoc: Y.Doc,
  range: { from: number; to: number },
  color: HighlightColor,
  remove: RemoveHighlights,
): "added" | "removed" | "recolored" | "noop" {
  const map = ydoc.getMap<Annotation>(Y_MAP_ANNOTATIONS);
  const inFlight = inFlightFor(ydoc);
  const matches = candidates(map, range);
  if (matches.some((ann) => inFlight.has(ann.id))) return "noop";

  for (const ann of matches) {
    if (ann.color !== color) return recolorHighlight(ydoc, ann.id, range, color);
    requestRemoval(ydoc, [ann.id], remove, color);
    return "removed";
  }
  addHighlight(ydoc, range, color);
  return "added";
}

/** Would {@link clearHighlight} remove anything on this exact range? */
export function hasClearableHighlight(ydoc: Y.Doc, range: { from: number; to: number }): boolean {
  const inFlight = inFlightFor(ydoc);
  return candidates(ydoc.getMap<Annotation>(Y_MAP_ANNOTATIONS), range).some(
    (ann) => !inFlight.has(ann.id),
  );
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
 * match is sent to `remove`; the server deletes them (#2553). A match whose
 * removal is already in flight is not asked for again.
 */
export function clearHighlight(
  ydoc: Y.Doc,
  range: { from: number; to: number },
  remove: RemoveHighlights,
): "removed" | "noop" {
  const map = ydoc.getMap<Annotation>(Y_MAP_ANNOTATIONS);
  const inFlight = inFlightFor(ydoc);
  const keys = candidates(map, range)
    .map((ann) => ann.id)
    .filter((key) => !inFlight.has(key));
  if (keys.length === 0) return "noop";
  requestRemoval(ydoc, keys, remove);
  return "removed";
}
