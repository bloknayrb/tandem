/**
 * Attaching a document's annotation envelope to its Y.Doc.
 *
 * Split out of `mcp/file-opener.ts` for ADR-034 Unit 7a (that module was
 * deleted in Unit 7c). Both the open pipeline and `renameDocument` wire
 * annotations, and neither needed anything else file-opener held, so this sits
 * below both rather than between them.
 */

import path from "path";
import type * as Y from "yjs";
import type { Annotation, TandemNotification } from "../../shared/types.js";
import { generateNotificationId } from "../../shared/utils.js";
import { docHash } from "../annotations/doc-hash.js";
import { type OlderHash, recoverRenamedEnvelope } from "../annotations/rename-recovery.js";
import { closeStore, createStore } from "../annotations/store.js";
import {
  loadAndMerge,
  persistSnapshot,
  queueClosingSnapshot,
  type SyncContext,
} from "../annotations/sync.js";
import { isEnvelopeUnread, noteEnvelopeUnread } from "../annotations/unread-envelope.js";
import { getFileSyncContextForDoc } from "../events/file-sync-registry.js";
import { getFileSyncContext, setFileSyncContext } from "../events/queue.js";
import { collectAnnotations, refreshAllRanges } from "../mcp/annotations.js";
import { pushNotification } from "../notifications.js";
import {
  addStartupNotice,
  isStartupRestoreInProgress,
  removeStartupNotice,
} from "../startup-notices.js";
import { placeClosedFileAnchors } from "./closed-file-anchors.js";
import { notifyDetached, type RemappedRecords } from "./detached-notice.js";
import { syncFileComments } from "./pmd-comments-in.js";
import type { OlderText } from "./stale-session-anchors.js";

/**
 * Re-anchor every annotation whose relRange belongs to a destroyed lineage
 * (#1800 fallback restore). The clone copies annotation RECORDS byte-exact
 * but their CRDT anchors point at the scratch doc's lineage, so
 * `createAbsolutePositionFromRelativePosition` returns null on the live doc
 * and every restored annotation would take `refreshRange`'s dead-relRange
 * branch — re-anchored from stored flat offsets, which is only safe because
 * the clone is byte-exact. Byte-exactness expires at the first edit, so the
 * repair cannot wait for whoever calls `refreshAllRanges` next: nothing on
 * the NORMAL open path calls it (every other server caller is downstream of a
 * later action and the client never writes back — the reload remap
 * (`reload-remap.ts`) runs only on a content-replacing reload and never reaches
 * the fallback restore), while `loadAndMerge` snapshots the dead relRange into
 * the durable envelope on this very open.
 *
 * `map` is a PARAMETER, not `doc.getMap(Y_MAP_ANNOTATIONS)` computed here:
 * this module has no `shared/constants.ts` edge and computing it here would
 * add a second boundary row. The caller already holds the map.
 *
 * The hash is `docHash(filePath)`, mirroring the watcher's reload hash — not
 * the document id, which is a different key entirely.
 *
 * `MCP_ORIGIN` over note records is correct: `collectAnnotations` does not
 * filter notes, anchor maintenance is not an edit/resolve/remove (ADR-027
 * guards those, and the watcher's reload already refreshes under the same
 * default origin), `MCP_ORIGIN` is in `CHANNEL_SKIP` (no spurious channel
 * event), and the dirty observer watches the body fragment only.
 *
 * The repair rewrites every record through `sanitizeAnnotation` (inside
 * `collectAnnotations`) and persists the normalized shape — a silent legacy
 * migration on the recovery path, and with the post-merge call site reaching
 * DISK, broader than "on the recovery path". A "byte-identical to the
 * fallback's record" assertion would therefore be wrong; assert resolution.
 *
 * Two call sites in `documents/open.ts`: (a) inside the clone transact with
 * `skipTransact: true` (the default would re-tag with `withMcp`, the wrong
 * origin here and a nested re-tag) — persisted because `loadAndMerge` runs
 * later and reads the Y.Maps directly, origin-blind; (b) after the merge,
 * gated on the restore result carrying the cloned records, inside the anchor
 * overlay's single `withMcp` transaction (so `skipTransact: true` there too) —
 * by then the durable observer is attached and only a non-`DURABLE_SKIP`
 * origin queues the repaired state to disk (#1863). `pmd-refill-cells.ts` calls it
 * too, around the characters it puts back.
 */
export function repairClonedAnchors(
  doc: Y.Doc,
  map: Y.Map<unknown>,
  filePath: string,
  opts: { skipTransact: boolean },
): void {
  refreshAllRanges(collectAnnotations(map, docHash(filePath)), doc, map, opts);
}

/**
 * The live map's annotation records keyed by id, normalized through
 * `collectAnnotations` under `docHash(filePath)` — the key `repairClonedAnchors`
 * uses. The fallback restore reads it once after the clone-time repair (the
 * cloned records) and once after the merge (the records the anchor overlay
 * compares against) (#1863). It lives here so `documents/open.ts` gains no
 * `mcp/annotations.ts` edge.
 */
export function annotationsById(
  map: Y.Map<unknown>,
  filePath: string,
): ReadonlyMap<string, Annotation> {
  return new Map(collectAnnotations(map, docHash(filePath)).map((a) => [a.id, a]));
}

/**
 * Write the document's current annotation state to its durable envelope now,
 * for a write whose origin the durable observer skips (#1696: Settings > Replay
 * tutorial re-creates tombstoned seeds under `withInternal`, and without this
 * the resurrection lives only in the session file).
 *
 * A no-op when the document has no file-sync context (the store feature is off,
 * or `wireAnnotationStore` failed). A failed write is logged, never thrown: the
 * store has already recorded and surfaced it, and an open must not fail on
 * annotation durability.
 */
export async function persistEnvelopeNow(id: string, doc: Y.Doc, filePath: string): Promise<void> {
  const ctx = getFileSyncContext(id);
  if (ctx === undefined) return;
  try {
    await persistSnapshot(ctx.store, doc, ctx.docHash, filePath);
  } catch (err) {
    console.error("[Tandem] persistEnvelopeNow failed for %s (%s):", id, filePath, err);
  }
}

/**
 * Write what is still waiting for a closing document's envelope. One closed as it
 * was saved (`clean`) is first snapshotted again: typing moves the comments
 * without writing them, and the next open places them by the text kept there.
 */
export function closeAnnotationStore(
  id: string,
  doc: Y.Doc,
  filePath: string,
  clean: boolean,
): Promise<void> {
  removeStartupNotice(wireNoticeKey(id));
  const ctx = clean ? getFileSyncContextForDoc(doc) : undefined;
  if (ctx) queueClosingSnapshot(ctx);
  return closeStore(docHash(filePath));
}

/** The store is wired and saving by now, so what fails here must not say it isn't. */
function afterWiring(
  id: string,
  doc: Y.Doc,
  filePath: string,
  placed: RemappedRecords | undefined,
): void {
  try {
    // After the merge, so the notes already here and the removals are known.
    syncFileComments(id, filePath);
    notifyDetached(id, doc, placed);
  } catch (err) {
    console.error("[Tandem] After wiring the comments of %s (%s):", id, filePath, err);
  }
}

const wireNoticeKey = (id: string) => `annotation-wire:${id}`;

/**
 * Wire a document's annotations to the durable per-doc store.
 *
 * Runs `loadAndMerge` so on-disk state merges with whatever the Y.Doc already
 * holds (session restore, force-reload content, or a freshly-loaded file),
 * then registers the resulting observer cleanup against the event queue's
 * per-doc registry so reattach-on-doc-swap keeps persistence alive.
 *
 * Errors here MUST NOT fail the open — annotations are additive durability,
 * not required for rendering. We log and continue.
 *
 * Returns `{ wired: boolean }` so callers that care about a genuine internal
 * failure can branch on it (#1057). `wired` is `true` only when `loadAndMerge`
 * AND `setFileSyncContext` both ran to completion. An internal failure (e.g. a
 * `loadAndMerge` throw) is still SWALLOWED — the open/save must never fail — but
 * now reports `{ wired: false }` so the caller knows `setFileSyncContext` never
 * ran and any prior file-sync context is still registered and live.
 * `renameDocument` gates its old-envelope removal on this to close the
 * internal-failure steal vector that the boundary-rejection guard alone misses.
 * (Boundary rejections — e.g. a failed dynamic import upstream — are unaffected
 * here and continue to propagate to the caller's own try/catch.)
 */
export async function wireAnnotationStore(
  id: string,
  doc: Y.Doc,
  filePath: string,
  opts?: {
    allowRecovery?: boolean;
    migrateTombstonesFrom?: string;
    /**
     * For a content-replacing reload: moves the records the merge took from the
     * file, and answers whether it did (#2269). Without it they are placed as a
     * closed file's are.
     */
    afterMerge?: (fileWonIds: ReadonlySet<string>) => boolean;
    /** Older texts of the file, for placing those records (`findStaleText`). */
    older?: readonly OlderText[];
    /** Passed through to `recoverRenamedEnvelope`. */
    olderHash?: OlderHash;
  },
): Promise<{ wired: boolean }> {
  const hash = docHash(filePath);
  try {
    // Rename recovery (#313): on a genuine first open, if no envelope with rows
    // exists at this document's path-hash, the file may have been renamed (new
    // path -> new hash), orphaning its annotations. Try to re-associate an
    // orphaned envelope by exact content match. Runs BEFORE loadAndMerge so the
    // re-keyed envelope is the one loadAndMerge picks up. Recovery gates itself
    // on the target holding no file or a row-less one (the boot sweep's trim
    // of a deleted tutorial seed or Word comment, #2009, whose tombstones it
    // keeps), so it never steals from a live envelope.
    //
    // Only enabled for the normal-open path: recovery is a FIRST-OPEN-only
    // heuristic, and a force-reload is a reload of an already-open document
    // that has its own envelope (kept since #1813 — clearAndReload no longer
    // unlinks it), so an orphan match there would be a stale one.
    // upload:// recovery is deferred (see rename-recovery.ts header).
    if (opts?.allowRecovery) {
      await recoverRenamedEnvelope(doc, hash, filePath, opts.olderHash);
    }

    const store = createStore(hash, { filePath });
    // Rename only (#1040, windows a2/a3): `migrateTombstonesFrom` (the oldHash)
    // tells loadAndMerge to fold the oldHash tombstone ledger forward into this
    // (new) hash AFTER its `store.load()` read but BEFORE the merge consults the
    // ledger. That single, precisely-placed fold catches a DELETE that arrives
    // either before this call (recorded into oldHash during the fs.rename) or
    // DURING the load read (recorded by the still-attached old observer), so the
    // merge applies the tombstone instead of re-inserting the just-deleted record
    // from the RMW envelope. Undefined on every normal open/reload — no fold.
    let placed: RemappedRecords | undefined;
    const ctx: SyncContext = { ydoc: doc, store, docHash: hash, meta: { filePath } };
    const cleanup = await loadAndMerge(ctx, {
      migrateTombstonesFrom: opts?.migrateTombstonesFrom,
      afterMerge: (ids, file) => {
        // A reload's remap knows the comments this document had. Ones it lacked
        // until now are placed as a closed file's are, by the text kept with them.
        if (opts?.afterMerge && !isEnvelopeUnread(hash)) return opts.afterMerge(ids);
        placed = placeClosedFileAnchors(doc, filePath, file, opts?.older);
        return placed !== undefined;
      },
    });
    setFileSyncContext(id, ctx, cleanup);
    noteEnvelopeUnread(hash, false);
    removeStartupNotice(wireNoticeKey(id));
    afterWiring(id, doc, filePath, placed);
    return { wired: true };
  } catch (err) {
    // Annotations are additive durability — never block a doc open. But a
    // silent console.error means the user never knows their pre-existing
    // annotations aren't loading and new ones won't persist. Surface via
    // the notification bus (deduped per-file so a per-route retry storm
    // doesn't flood the UI).
    console.error("[Tandem] wireAnnotationStore failed for %s (%s):", id, filePath, err);
    // Whatever failed, the document may lack the file's comments now.
    noteEnvelopeUnread(hash, true);
    const notice: TandemNotification = {
      id: generateNotificationId(),
      type: "save-error",
      severity: "warning",
      message: `Tandem couldn't load the saved comments of ${path.basename(filePath) || id}. Some may be missing, and nothing you add or change in the margin is being saved. The file they are in was left as it was: close the document and open it again to try once more.`,
      dedupKey: wireNoticeKey(id),
      timestamp: Date.now(),
    };
    pushNotification(notice);
    // Nobody is connected yet to hear it live (#1662).
    if (isStartupRestoreInProgress()) addStartupNotice(notice);
    // Signal the internal failure to callers that care (#1057). `wired:false`
    // means setFileSyncContext did NOT run, so the prior file-sync context (if
    // any) is still registered and live. renameDocument uses this to fire its
    // !rewired guard and dispose the stale oldHash observer before clear(),
    // closing the steal vector even on an internal loadAndMerge throw. Other
    // callers ignore the result — the swallow keeps open/save non-fatal.
    return { wired: false };
  }
}
