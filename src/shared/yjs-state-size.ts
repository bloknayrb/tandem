import * as Y from "yjs";

/**
 * How large a live document's whole state is, without encoding it on every
 * change (#2618). Encoding a 53 MB state takes about 0.7 s, so between exact
 * measurements this keeps an upper bound: the last measurement, plus twice each
 * update's own size (an insertion inside a run also splits it), plus the splits
 * its deletions cause, which an update barely shows. `tests/shared/yjs-state-size.test.ts`
 * holds the bound against random edits. An update waiting for one that is missing
 * is not counted until the next measurement, since Yjs reports nothing for it.
 */
export interface StateSize {
  upperBound(): number;
  /** The real size. Encodes the document if it changed since the last call. */
  measure(): number;
  /** What `measure` last answered. */
  lastMeasured(): number;
}

/** Two more items to name, each with ids that can take eight bytes or more. */
const BYTES_PER_DELETED_RANGE = 64;
const trackers = new WeakMap<Y.Doc, StateSize>();

/** The tracker for `doc`, started (with one measurement) at the first call. */
export function stateSizeOf(doc: Y.Doc): StateSize {
  const existing = trackers.get(doc);
  if (existing) return existing;

  let measured = Y.encodeStateAsUpdate(doc).byteLength;
  let grown = 0;
  doc.on("update", (update: Uint8Array, _origin: unknown, _doc: Y.Doc, tr: Y.Transaction) => {
    grown += update.byteLength * 2;
    for (const ranges of tr.deleteSet.clients.values()) {
      grown += ranges.length * BYTES_PER_DELETED_RANGE;
    }
  });

  const tracker: StateSize = {
    upperBound: () => measured + grown,
    measure: () => {
      if (grown > 0) {
        measured = Y.encodeStateAsUpdate(doc).byteLength;
        grown = 0;
      }
      return measured;
    },
    lastMeasured: () => measured,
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
  const exact = size.measure() + added;
  return exact > limit ? exact : null;
}
