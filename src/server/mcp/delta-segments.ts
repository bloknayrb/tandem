/**
 * Writing formatted runs into a `Y.XmlText`, in time linear in their number.
 *
 * One `insert` per run is quadratic: with formatting Yjs cannot use its search
 * markers, so each insert walks the text from its start, and a paragraph of
 * 10,000 links blocked the server for 10 seconds or more as it opened.
 * `applyDelta` keeps its place, but one `applyDelta` of all the runs as they
 * are stores a mark again for every run it spans: a 54 KB file with one long
 * link around 1,000 runs became 50 MB. So a mark that neighbours share is set
 * in a pass of its own, once over its whole span.
 */

import * as Y from "yjs";

export type DeltaSegment = { insert: string | object; attributes?: Record<string, unknown> };

/** One stretch that carries `value` for a mark, in the target's own offsets. */
type Span = { from: number; to: number; value: unknown };
type Run = { insert: string | object; length: number; marks: Map<string, unknown> };

/** Shallow value equality, as yjs `equalFlat`. */
export function sameMarkValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return (
    ka.length === kb.length &&
    ka.every((k) => (a as Record<string, unknown>)[k] === (b as Record<string, unknown>)[k])
  );
}

const shares = (other: Run | undefined, name: string, value: unknown): boolean =>
  other?.marks.has(name) === true && sameMarkValue(other.marks.get(name), value);

/** An embed already in a document is cloned, so that it is not moved out of its source. */
function embedOf(insert: object): object {
  if (!(insert instanceof Y.XmlElement)) return { ...insert };
  return insert.doc === null ? insert : insert.clone();
}

/** The runs to write: empty ones dropped, and neighbours with equal marks joined. */
function toRuns(segments: Iterable<DeltaSegment>): Run[] {
  const runs: Run[] = [];
  for (const { insert, attributes } of segments) {
    if (insert === "") continue;
    const marks = new Map(Object.entries(attributes ?? {}).filter(([, value]) => value != null));
    const last = runs.at(-1);
    if (typeof insert !== "string") {
      runs.push({ insert: embedOf(insert), length: 1, marks });
    } else if (
      typeof last?.insert === "string" &&
      last.marks.size === marks.size &&
      [...marks].every(([name, value]) => shares(last, name, value))
    ) {
      last.insert += insert;
      last.length += insert.length;
    } else {
      runs.push({ insert, length: insert.length, marks });
    }
  }
  return runs;
}

/**
 * Insert delta `segments` into a Y.XmlText starting at `pos` (its end, if `pos`
 * is past it), preserving inline formatting. The text inserted takes only the
 * marks its segment names, never those of the character before it.
 * `insertPlainTextAtOffset` keeps the same invariant with resolved marks (#1823).
 */
export function insertDeltaSegments(
  target: Y.XmlText,
  segments: Iterable<DeltaSegment>,
  pos = 0,
): void {
  const runs = toRuns(segments);
  if (runs.length === 0) return;
  // A retain past the end would add newlines. A detached text has no length to
  // ask for: Yjs runs these calls, in order, once it is attached.
  let at = target.doc === null ? pos : Math.min(pos, target.length);
  const content: object[] = at > 0 ? [{ retain: at }] : [];
  const shared = new Map<string, Span[]>();
  for (const [i, run] of runs.entries()) {
    const own: Record<string, unknown> = {};
    const end = at + run.length;
    for (const [name, value] of run.marks) {
      if (shares(runs[i - 1], name, value)) {
        // The run before opened this span, so it is the last one of its name.
        (shared.get(name)?.at(-1) as Span).to = end;
      } else if (shares(runs[i + 1], name, value)) {
        const spans = shared.get(name) ?? [];
        spans.push({ from: at, to: end, value });
        shared.set(name, spans);
      } else {
        own[name] = value;
      }
    }
    content.push({ insert: run.insert, attributes: own });
    at = end;
  }
  target.applyDelta(content);
  for (const [name, spans] of shared) target.applyDelta(retainsFor(name, spans));
}

/** The delta that sets `name` over each of `spans`, which are in order. */
function retainsFor(name: string, spans: Span[]): object[] {
  const ops: object[] = [];
  let at = 0;
  for (const { from, to, value } of spans) {
    if (from > at) ops.push({ retain: from - at });
    ops.push({ retain: to - from, attributes: { [name]: value } });
    at = to;
  }
  return ops;
}
