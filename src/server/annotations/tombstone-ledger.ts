/**
 * The in-memory ledger of removed annotations and replies, one per document.
 * `sync.ts` seeds it from the annotation file, records into it and writes it
 * back; other modules reach it through that file's exports.
 */
import type { TombstoneRecordV1 } from "./schema.js";

/**
 * Tombstones live in memory, keyed by docHash → (annotationId → record).
 * Inner Map collapses dedup-by-id to a single lookup; the disk envelope still
 * carries a flat array, so `snapshot()` materializes via `Array.from(...)`.
 */
export const tombstonesByDoc = new Map<string, Map<string, TombstoneRecordV1>>();

/**
 * Record a deletion. Appends a tombstone at `prevRev + 1` (so the tombstone
 * wins any subsequent stale-peer merge that carries the pre-deletion copy).
 *
 * PURE STATE MUTATION — no store write is queued here. The annotation
 * observer (`registerAnnotationObserver`) calls this automatically on every
 * non-file-sync Y.Map delete event, snapshotting the pre-delete `rev` from
 * `YMapEvent.changes.keys`. Callers that want a synchronous tombstone
 * record without waiting for the observer can still call this directly —
 * it is idempotent.
 *
 * Idempotent: a duplicate call with the same `(id, rev)` (or an older rev
 * for the same id) is a no-op. Guards against unbounded array growth if a
 * caller double-fires (and is the contract relied on when the observer
 * fires after a caller-side `recordTombstone`).
 *
 * **This MINTS a record; it does not carry one.** The result is always a fresh
 * `{ id, rev, deletedAt: Date.now() }`, so a caller reseeding from a STORED
 * tombstone keeps the rev and loses the original `deletedAt` and any
 * passthrough fields — and `deletedAt` is what `cleanupStaleTombstones` ages
 * against, so the reseed resets that clock. `migrateTombstoneLedger` spreads
 * instead, which is why the two differ. The one reseeding caller today
 * (`rename-recovery.ts`) is fail-safe under this and says so at its call site;
 * a new one must check its own case rather than inherit that reasoning.
 */
export function recordTombstone(docHash: string, annotationId: string, prevRev: number): void {
  const newRev = prevRev + 1;
  let entries = tombstonesByDoc.get(docHash);
  if (!entries) {
    entries = new Map();
    tombstonesByDoc.set(docHash, entries);
  }
  const existing = entries.get(annotationId);
  if (existing && existing.rev >= newRev) return; // existing entry already wins
  entries.set(annotationId, { id: annotationId, rev: newRev, deletedAt: Date.now() });
}

/**
 * Read-only accessor for tests and for `injectTutorialAnnotations`, which
 * skips a seed whose id is tombstoned here (#1696). Returns a defensive copy
 * so callers can't mutate the module-internal array.
 */
export function getTombstones(docHash: string): TombstoneRecordV1[] {
  const entries = tombstonesByDoc.get(docHash);
  return entries ? Array.from(entries.values()) : [];
}

/**
 * Drop the tombstones of records their own importer removed, straight after the
 * transaction that did (a snapshot is taken later). A `.pmd`'s comment that
 * left the file may come back, so what is left in the ledger are the removals
 * someone chose, which the importer keeps to. A stale copy that brings such a
 * record back is harmless: the next import removes it again.
 */
export function forgetTombstones(docHash: string, ids: Iterable<string>): void {
  const entries = tombstonesByDoc.get(docHash);
  if (entries) for (const id of ids) entries.delete(id);
}

/**
 * Migrate (merge) the in-memory tombstone ledger from `fromHash` into
 * `toHash`, in place. Used by `renameDocument` (#1040) to carry tombstones
 * across the oldHash → newHash rename WITHOUT a window where neither ledger
 * holds a just-recorded deletion.
 *
 * Why a union, not a move: a concurrent DELETE arriving during the rename's
 * observer-detached gap (window (a)) records into the OLD-hash ledger via the
 * still-attached observer. Folding old → new (dedup by id, highest rev wins)
 * means that late tombstone survives into the post-rename envelope instead of
 * being dropped — closing the resurrection window. Idempotent: re-running is a
 * no-op, and a record already present at an equal-or-higher rev under `toHash`
 * is preserved.
 *
 * Order-independent **on `rev`**, which is the only field any merge rule reads.
 * Not order-independent on the rest of the record: first writer wins a rev tie,
 * so under two folds into one destination the surviving `deletedAt` (and every
 * passthrough field) depends on fold order — and `deletedAt` is what
 * `cleanupStaleTombstones` ages against. It takes two folds from DIFFERENT
 * sources to observe, and no caller does that today. A rename does fold twice
 * into one destination (`document-service.ts` before the RMW snapshot, then
 * `loadAndMerge`'s `migrateTombstonesFrom`), but both folds share one source and
 * the first spreads it, so the records re-entering on the second are
 * byte-identical and the order dependence is unobservable. That is a property of
 * the call graph, not of this function, and nothing asserts it: a second fold
 * SOURCE is a change in kind here while looking like a change in degree at the
 * call site.
 *
 * The `fromHash` ledger is left intact; the caller's subsequent
 * `clearFileSyncContext` / observer teardown ("close" phase) deletes it.
 */
export function migrateTombstoneLedger(fromHash: string, toHash: string): void {
  if (fromHash === toHash) return;
  const from = tombstonesByDoc.get(fromHash);
  if (!from || from.size === 0) return;
  let to = tombstonesByDoc.get(toHash);
  if (!to) {
    to = new Map();
    tombstonesByDoc.set(toHash, to);
  }
  for (const [id, stone] of from) {
    const existing = to.get(id);
    if (!existing || stone.rev > existing.rev) {
      // Re-key the record under the new hash. Spread the source so passthrough
      // fields (TombstoneRecordSchemaV1 is `.passthrough()`) carry over, not just
      // id/rev/deletedAt.
      to.set(id, { ...stone });
    }
  }
}
