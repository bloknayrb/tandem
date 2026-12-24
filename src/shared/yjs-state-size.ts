import * as Y from "yjs";

/**
 * How large a live document's whole state is, without encoding it on every
 * change (#2618). Encoding a 53 MB state takes about 0.7 s, so between exact
 * measurements this keeps an upper bound: the last measurement, plus twice each
 * update's own size (an insertion inside a run also splits it), plus the splits
 * its deletions cause, which an update barely shows. `tests/shared/yjs-state-size.test.ts`
 * holds the bound against random edits.
 */
export interface StateSize {
  /** Never below the real size. */
  upperBound(): number;
  /** Encodes the document, and tightens the bound to the answer. */
  measure(): number;
  /** How much the bound has grown since the last `measure`. */
  grownSinceMeasure(): number;
}

const BYTES_PER_DELETED_RANGE = 32;
const trackers = new WeakMap<Y.Doc, StateSize>();

/** The tracker for `doc`, started (with one measurement) at the first call. */
export function stateSizeOf(doc: Y.Doc): StateSize {
  const existing = trackers.get(doc);
  if (existing) return existing;

  let measured = 0;
  let grown = 0;
  const measure = () => {
    measured = Y.encodeStateAsUpdate(doc).byteLength;
    grown = 0;
    return measured;
  };
  measure();
  doc.on("update", (update: Uint8Array, _origin: unknown, _doc: Y.Doc, tr: Y.Transaction) => {
    grown += update.byteLength * 2;
    for (const ranges of tr.deleteSet.clients.values()) {
      grown += ranges.length * BYTES_PER_DELETED_RANGE;
    }
  });

  const tracker: StateSize = {
    upperBound: () => measured + grown,
    measure,
    grownSinceMeasure: () => grown,
  };
  trackers.set(doc, tracker);
  return tracker;
}

/**
 * The size `doc` would have with `added` more bytes, when that is over `limit`;
 * null when it fits. Encodes the document only when the bound cannot settle it.
 */
export function sizeIfOver(doc: Y.Doc, added: number, limit: number): number | null {
  const size = stateSizeOf(doc);
  if (size.upperBound() + added <= limit) return null;
  if (size.grownSinceMeasure() === 0) return size.upperBound() + added;
  const exact = size.measure() + added;
  return exact > limit ? exact : null;
}
