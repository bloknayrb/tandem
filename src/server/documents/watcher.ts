/**
 * Reloading a document from disk, and the watcher that triggers it.
 *
 * Split out of `mcp/file-opener.ts` for ADR-034 Unit 7a. The reload lifecycle
 * is a self-contained loop -- watch, decide conflict-vs-reload, repopulate and
 * remap the annotations (`reload-remap.ts`, #2269) -- that shared nothing with
 * the open entries beyond living in the same file.
 *
 * `reloadInProgress` travels with `reloadFromDisk` deliberately. It is the
 * per-document concurrent-reload guard, and it has two callers outside this
 * module (`restoreDocumentFromBackup` and `resolveExternalConflict`, both of
 * which turn a skip into a coded failure rather than reporting a success the
 * Y.Doc does not reflect). Duplicating the Set would leave both halves green
 * while silently no longer suppressing anything.
 *
 * Those two callers were in `mcp/` when this was written, so the original
 * reason given here was that leaving the guard behind would make this module
 * import back into `mcp/`. Unit 7c moved them to `documents/reload-family.ts`,
 * which retires that argument but NOT the decision: the guard is a published
 * acquire/release contract with named callers outside this file, and that is
 * what makes it an interface rather than an internal detail. Do not read the
 * retired argument as licence to un-export it.
 */

import { EventEmitter } from "events";
import fs from "fs/promises";
import path from "path";
import type * as Y from "yjs";
import {
  MAX_FILE_SIZE,
  mayHoldUnsavedWork,
  Y_MAP_AWARENESS,
  Y_MAP_DOCUMENT_META,
  Y_MAP_EXTERNAL_CONFLICT,
  Y_MAP_SAVED_AT_VERSION,
  Y_MAP_USER_AWARENESS,
} from "../../shared/constants.js";
import { withReload } from "../../shared/origins.js";
import { generateNotificationId } from "../../shared/utils.js";
import { attachObservers } from "../events/queue.js";
import { getAdapter, type Prepared, readsBytes } from "../file-io/index.js";
import { isWatched, selfWroteSince, watchFile } from "../file-watcher.js";
import { pushNotification } from "../notifications.js";
import { mtimeOf } from "../session/manager.js";
import { getDocument, getOrCreateDocument } from "../yjs/provider.js";
import { applyAfterSwap, captureForSwap } from "./attribution.js";
import {
  type DiskVersion,
  forgetBase,
  hashVersion,
  readVersionForEvent,
  resumeBase,
  setBase,
  standsOn,
  standsOnAnother,
  suspendBase,
} from "./base-version.js";
import { changedOnDiskSince, flagExternalConflict, readPendingConflict } from "./conflict.js";
import { bumpContentGeneration } from "./content-generation.js";
import { notifyDetached } from "./detached-notice.js";
import { isDirty, markClean } from "./dirty.js";
import { noteReplacing, settle } from "./just-opened.js";
import { syncFileComments } from "./pmd-comments-in.js";
import { notifyReloadIssues, reloadTargetLost } from "./populate.js";
import { revokeOverwriteApproval } from "./read-only-file.js";
import { getOpenDocs } from "./registry.js";
import type { ReloadRemap } from "./reload-remap.js";
import { assertReloadFits, fileTooLargeError, isTooLargeError } from "./sync-state-cap.js";

/** Per-document concurrent-reload guard -- see the module header. */
const reloadInProgress = new Set<string>();

/**
 * Is a reload holding this document's guard right now?
 *
 * `restoreDocumentFromBackup` checks this BEFORE writing the snapshot to disk:
 * `reloadFromDisk` would otherwise skip silently, leaving the Y.Doc on
 * pre-restore content while disk holds the snapshot bytes. A read-only probe,
 * so it deliberately cannot be used to acquire.
 */
export function isReloadInProgress(id: string): boolean {
  return reloadInProgress.has(id);
}

/**
 * Take the guard, or report that someone else holds it.
 *
 * Exported alongside `releaseReloadGuard` because `reloadDocumentFromMarkdown`
 * runs its own clear+repopulate transaction and must serialize against the
 * watcher path -- two of them interleaving on one Y.Doc is the failure this
 * Set exists to prevent. A named acquire/release pair rather than the Set
 * itself: a second module holding a mutable Set can desynchronize it in ways
 * no test would name.
 */
export function acquireReloadGuard(id: string): boolean {
  if (reloadInProgress.has(id)) return false;
  reloadInProgress.add(id);
  return true;
}

/** When each document's watcher last found another program's change (self-writes and attributes filtered). */
const externalChangeAt = new Map<string, number>();

/** Each document's watcher callback, for a change that no event is going to report. */
const deliverers = new Map<string, () => Promise<void>>();

/**
 * Look at the document's file as if an event had just arrived. For an open,
 * forced or not: what another program wrote while it was parsing (seconds for a
 * large file) came before the watch, or was loaded and then replaced by it.
 */
export async function checkFileAgain(id: string): Promise<void> {
  await deliverers.get(id)?.();
}

/** `checkFileAgain`, when the file's modified time is no longer `before`. */
async function checkAgainIfModified(
  id: string,
  filePath: string,
  before: number | null,
): Promise<void> {
  const now = await mtimeOf(filePath);
  if (now !== null && now !== before) await checkFileAgain(id);
}

/**
 * `checkFileAgain`, when the file no longer holds the version the document stands
 * on. Returns whether it did. Not for one that can't be read: whatever holds it
 * ends in an event.
 */
export async function checkAgainIfReplaced(id: string, filePath: string): Promise<boolean> {
  const doc = getDocument(id);
  const asked = doc && readPendingConflict(doc);
  // A restored session's question is about that very difference.
  if (asked?.kind === "unsaved-restore" && asked.diskChanged) return false;
  // As an event's, so that a save waits for it: autosave is already running.
  const version = await readVersionForEvent(id, filePath);
  if (!version || !standsOnAnother(id, version.hash)) return false;
  await checkFileAgain(id);
  return true;
}

/**
 * After an open or a rename, during which nothing watched the file. The bytes
 * come first: a write can keep the old modified time, and one within a second of
 * the last save looks no newer than it.
 */
export async function checkAgainAfterGap(
  id: string,
  filePath: string,
  before: number | null,
): Promise<void> {
  if (await checkAgainIfReplaced(id, filePath)) return;
  await checkAgainIfModified(id, filePath, before);
}

/**
 * For a guard holder about to save (a source-view commit): did the watcher
 * deliver another program's write since `since`? A large `.md` parse holds the
 * guard for seconds (#2610 review), and the save would overwrite that write,
 * whose delivery is deferred and then skipped as Tandem's own bytes. Flags the
 * conflict instead, so Keep saves the commit and Reload takes the disk. Read
 * from the watcher rather than the disk: a write still inside the 500 ms
 * debounce at the save is not seen, as before the worker parse.
 * An event still being read is the save's to wait for (`eventsRead`).
 */
export function flagIfChangedSince(
  id: string,
  doc: Y.Doc,
  filePath: string,
  since: number,
): boolean {
  if ((externalChangeAt.get(id) ?? 0) < since) return false;
  // That write's own delivery says which version it is.
  forgetBase(id);
  flagExternalConflict(id, doc, filePath, {
    kind: "external-edit",
    diskChanged: true,
    detectedAt: Date.now(),
  });
  return true;
}

/**
 * Release a guard taken with `acquireReloadGuard`. Safe to call unheld. A
 * watcher delivery that found the guard held runs now (#2610 review): with a
 * large `.md` parsing in a worker the guard is held for seconds, and a second
 * external write in that window was otherwise dropped under a "reloaded" toast.
 */
export function releaseReloadGuard(id: string): void {
  reloadInProgress.delete(id);
  guardReleases.emit("release", id);
}

/**
 * Guard releases, for deferred watcher deliveries. An emitter rather than a map
 * of callbacks keyed by document id: each waiter filters for its own id.
 */
const guardReleases = new EventEmitter().setMaxListeners(0);
/**
 * Watchers with a delivery waiting on a release, keyed by document id and path:
 * one each, as it re-reads the disk, and a rename's new watcher waits apart
 * from the old one's (#2610 review).
 */
const deferredDeliveries = new Set<string>();

function deferDelivery(
  id: string,
  filePath: string,
  generation: number,
  deliver: () => Promise<void>,
): void {
  const key = `${id}\n${filePath}\n${generation}`;
  if (deferredDeliveries.has(key)) return;
  deferredDeliveries.add(key);
  const onRelease = (released: string) => {
    if (released !== id) return;
    guardReleases.off("release", onRelease);
    deferredDeliveries.delete(key);
    setImmediate(() => {
      // Off the watcher's own `.catch`: a throw here would be an unhandled
      // rejection, which exits the server (#2610 review).
      deliver().catch((err: unknown) =>
        console.error("[FileWatcher] deferred delivery failed for %s:", id, err),
      );
    });
  };
  guardReleases.on("release", onRelease);
}

/**
 * Swap `prepared` into an open document: the one content-replacing transaction
 * the file-watcher reload and a `.pmd` restore share, so neither can forget a
 * step (#2269 annotation remap, #2070 generation bump, awareness clear). With
 * `rebaseline` the content mirrors the file on disk: the saved-at stamp, the
 * conflict flag and the dirty flag are reset. Without it (a `.pmd` restore,
 * which never writes the file) the document is left dirty, as unsaved edits.
 * The caller holds the reload guard, and tells the user which annotations lost
 * their text (`notifyDetached`).
 */
export function swapContent(
  id: string,
  doc: Y.Doc,
  filePath: string,
  prepared: Prepared,
  opts: {
    atSwap?: (doc: Y.Doc) => void;
    rebaseline?: { mtimeMs: number; rawConflict: unknown };
  },
): ReloadRemap | undefined {
  let remapped: ReloadRemap | undefined;
  const adapter = getAdapter(prepared.format);
  noteReplacing(filePath);
  // Single transaction: capture annotation ranges, clear awareness,
  //    repopulate content, remap annotations. `withReload`: channel skips,
  //    durable-sync persists, the tombstone observer records — file-watcher
  //    reload semantics.
  withReload(doc, () => {
    opts.atSwap?.(doc);
    // While the OLD fragment is still live — after the swap its relRanges
    // resolve to nothing. Its own catch, like the apply below: an annotation
    // the capture cannot read must not block the content from landing.
    let remapInput: ReturnType<typeof captureForSwap> | undefined;
    try {
      remapInput = captureForSwap(doc, filePath);
    } catch (err) {
      console.error("[FileWatcher] reloadFromDisk: annotation capture failed for %s:", id, err);
    }
    // #2070: a parked local-model turn that captured the old generation sees
    // the replacement through this, since the Y.Doc instance is unchanged.
    bumpContentGeneration(doc);

    const awareness = doc.getMap(Y_MAP_AWARENESS);
    awareness.forEach((_, k) => awareness.delete(k));

    const userAwareness = doc.getMap(Y_MAP_USER_AWARENESS);
    userAwareness.forEach((_, k) => userAwareness.delete(k));

    // Repopulate content via adapter.apply (clears XmlFragment internally).
    // Any apply-time issues are dropped here — reload is a recovery path,
    // not a user-initiated open; surfacing inject failures via toast on
    // every file-watcher reload would be noisy. The original surface in
    // openFromDisk catches inject failures during the initial open.
    adapter.apply(doc, prepared, { fileName: path.basename(filePath) });

    // The body now mirrors the externally-written disk content. Refresh the
    // savedAt baseline to the file's mtime so the external-modification save
    // guard (stat.mtimeMs > lastSavedAt + 1000) doesn't permanently block
    // future saves against the pre-reload baseline, and clear any external-
    // conflict flag (#1069) — a completed reload IS the resolution.
    //
    // Guarded, not unconditional (review finding): steps 1's fs.stat/readFile
    // were async, so the file watcher could have flagged a NEWER conflict
    // while they were in flight. Deleting unconditionally would silently wipe
    // that newer, real conflict for content this reload never saw. Only clear
    // if the map's current raw value is still what was captured before the
    // read started.
    const meta = doc.getMap(Y_MAP_DOCUMENT_META);
    if (opts.rebaseline) {
      meta.set(Y_MAP_SAVED_AT_VERSION, opts.rebaseline.mtimeMs);
      if (meta.get(Y_MAP_EXTERNAL_CONFLICT) === opts.rebaseline.rawConflict) {
        meta.delete(Y_MAP_EXTERNAL_CONFLICT);
      }
    }
    // Its own catch: the content has landed, so a remap failure must not fail
    // the reload. The records then keep dead relRanges, which `refreshRange`
    // strips and reports `degraded`.
    try {
      if (remapInput) remapped = applyAfterSwap(doc, remapInput);
    } catch (err) {
      console.error("[FileWatcher] reloadFromDisk: annotation remap failed for %s:", id, err);
    }
  });

  // 3. Reattach event queue observers (idempotent)
  attachObservers(id, doc);

  // The body now mirrors the on-disk content we just read — clear the
  // autosave dirty flag so a file-watcher reload doesn't trigger a redundant
  // write-back (#851). Not for a content swap that is not the disk's.
  if (opts.rebaseline) markClean(id);
  return remapped;
}

/** A reload's swap: the file just read is the new baseline (its mtime, or now when unstatted). */
function reloadSwap(
  opts: { atSwap?: (doc: Y.Doc) => void } | undefined,
  diskStat: { mtimeMs: number } | null,
  rawConflict: unknown,
): Parameters<typeof swapContent>[4] {
  return {
    atSwap: opts?.atSwap,
    rebaseline: { mtimeMs: diskStat?.mtimeMs ?? Date.now(), rawConflict },
  };
}

/**
 * Reload document content from disk without clearing annotations.
 * Used by the file watcher when an external tool modifies the source file.
 *
 * Steps:
 * 1. Read new content from disk (async I/O outside transaction)
 * 2. Single `withReload` transaction: capture every annotation's range against
 *    the old content, clear awareness maps, repopulate content (NOT
 *    annotations), then remap every annotation onto the new content
 *    (`reload-remap.ts`, #2269). Content and annotation writes land together,
 *    so durable-sync persists them in one step and no read sees a record
 *    anchored into the destroyed fragment.
 * 3. Reattach event queue observers
 *
 * Returns `true` when the reload ran, `false` when it was skipped because a
 * concurrent reload holds the per-doc guard. **Every caller reads it** (#1641):
 * the file-watcher and external-conflict callers suppress their success toast
 * on a skip (the external-conflict caller, a user's button, reports the skip
 * instead — #1663; the watcher stays silent), and the backup-restore caller
 * turns a skip into RELOAD_IN_PROGRESS so it never reports success while the
 * Y.Doc still holds pre-restore content.
 */
export async function reloadFromDisk(
  id: string,
  filePath: string,
  format: string,
  opts?: {
    /**
     * Called synchronously inside the swap transaction, before the old
     * content is replaced: a restore (Claude's or the Version history's) and
     * the conflict banner's Reload read the unsaved edits typed during their
     * own awaits here (ADR-057, `keep-unsaved.ts`). Must not write
     * to the document. The watcher's own auto-reload never passes it.
     */
    atSwap?: (doc: Y.Doc) => void;
    /**
     * The caller measured and parsed this content against the live document
     * before it wrote the file this reload reads: a restore (#2621 review).
     * Refusing here would come after that write, leaving the backup's bytes on
     * disk under the previous content (#1310's split), so when the file still
     * holds `source` the reload swaps in `prepared` with no check and no second
     * parse, which for a large `.md` could itself be refused (#2610 review).
     * Edits typed between that check and this swap land in the headroom
     * `MAX_DOCUMENT_STATE_BYTES` keeps under the frame cap.
     */
    checked?: { source: string | Buffer; prepared: Prepared; written?: true };
    /**
     * The watcher's own auto-reload: checked after the parse, which for a large
     * `.md` is a worker taking seconds (#2610). True when the document gained
     * unsaved edits meanwhile; the reload then swaps nothing and returns false,
     * and the caller flags the conflict instead of overwriting those edits.
     */
    abortIf?: () => boolean;
  },
): Promise<boolean> {
  if (!acquireReloadGuard(id)) {
    console.error("[FileWatcher] reload already in progress for %s, skipping", id);
    return false;
  }
  suspendBase(id);
  try {
    console.error("[FileWatcher] reloadFromDisk: reloading %s from %s", id, filePath);

    const doc = getOrCreateDocument(id);
    // Captured RAW (not narrowed) before any async I/O, so the clear below can
    // do an identity comparison against whatever's in the map at delete-time —
    // see the comment there. Not `readPendingConflict()`: its narrowed return
    // rebuilds a fresh object every call, which would defeat the comparison.
    const rawConflictBeforeReload = doc.getMap(Y_MAP_DOCUMENT_META).get(Y_MAP_EXTERNAL_CONFLICT);

    // 1. Read new content outside the transaction (async I/O). Pre-parse
    //    through the adapter so we use the same code path as opens
    //    (ADR-036 + PR #707 review — single source of truth). For md/txt
    //    `parse` is essentially a no-op wrap; .pmd needs the raw Buffer
    //    (`readsBytes`).
    // Stat BEFORE the read: if another write lands in between, the loaded
    // content is NEWER than the recorded baseline, so the next save trips the
    // external-modification guard (safe, conservative). Stat-after-read would
    // invert that — a baseline newer than the loaded content masks the
    // interleaved write and lets a save overwrite it.
    const resolvedPath = path.resolve(filePath);
    const diskStat = await fs.stat(resolvedPath).catch(() => null);
    // #1982: a file over MAX_FILE_SIZE is refused before it is read. (A
    // failed stat falls through to the read, which reports it.)
    if ((diskStat?.size ?? 0) > MAX_FILE_SIZE) throw fileTooLargeError(path.basename(filePath));
    const read = await fs.readFile(resolvedPath);
    const hash = hashVersion(read);
    const fileContent = readsBytes(format) ? read : read.toString("utf-8");
    const reloadAdapter = getAdapter(format);
    const checked = opts?.checked;
    noteReplacing(filePath);
    const reuse = checked !== undefined && sameContent(checked.source, fileContent);
    const reloadPrepared = reuse ? checked.prepared : await reloadAdapter.parse(fileContent);
    // #1982: refuse before the swap when the post-swap state would not fit one
    // sync frame. No await from here to the swap, so the clone it measures is
    // the document the swap lands on; the `finally` releases the guard.
    // Only a restore, whose file is already written, skips the synchronous check: the banner's
    // Reload reuses the parse but not the size check, since edits can land in its awaits.
    if (!(reuse && checked.written)) assertReloadFits(doc, reloadPrepared, path.basename(filePath));
    // The parse can take seconds for a large `.md` (#2610): swap nothing into a
    // document closed meanwhile, or whose Y.Doc was replaced (#2610 review). Not
    // the registry entry's identity: rename, Save As and a read-only reopen
    // replace the entry of a document that stays open. Nor one the caller now refuses.
    const lost = reloadTargetLost(id, getDocument(id) !== doc);
    if (lost) throw lost;
    if (opts?.abortIf?.()) return false;

    const swap = reloadSwap(opts, diskStat, rawConflictBeforeReload);
    forgetBase(id); // For good, should the swap fail half way.
    const remapped = swapContent(id, doc, filePath, reloadPrepared, swap);
    setBase(id, hash); // No await since the swap.
    notifyDetached(id, doc, remapped);
    notifyReloadIssues(doc, reloadPrepared, filePath);
    syncFileComments(id, filePath);
    console.error("[FileWatcher] reloadFromDisk: complete for %s", id);
    return true;
  } finally {
    resumeBase(id);
    settle(filePath);
    releaseReloadGuard(id);
  }
}

/**
 * Wire up the file watcher for a document. Calls reloadFromDisk on
 * external changes and pushes a browser notification.
 *
 * A CLEAN doc reloads from disk in every format. A doc with
 * UNSAVED edits is NEVER auto-reloaded, in ANY format
 * (#1069, #1238): `reloadFromDisk` clears and repopulates the XmlFragment,
 * and the Y.Doc is the only copy of an unsaved edit. It gets an external-conflict flag the
 * client surfaces as a keep-vs-reload banner instead. EXPLICITLY read-only docs
 * are excluded from the DIRTY check — the user asked not to touch them, so a
 * merely-dirty one reloads.
 *
 * Since #1798 the check is `mayHoldUnsavedWork`, not `!readOnly`. "Can never be
 * saved" used to be the stated reason for the exclusion and is now the reason
 * AGAINST it for one tier: an `.html` opens read-only precisely because no save
 * path exists, which makes its dirty Y.Doc the only copy of those edits. That
 * tier gets the banner. Reloading over it would destroy the edits silently,
 * which is the class of bug #1238 exists to prevent.
 *
 * That exclusion does NOT extend to an ALREADY-pending conflict (review
 * finding): a document closed mid-conflict carries its `dirty` + `conflict`
 * flags into its session (closeDocumentById), and a carried conflict is
 * correctly re-raised even on a read-only reopen (maybeRestoreSession) — so a
 * doc can be simultaneously read-only, dirty, AND conflict-pending. Gating
 * only on `isDirty && !readOnly` would let a FURTHER external write on that
 * doc fall into the reload branch and silently destroy the still-unresolved
 * edits — exactly the class of bug #1238 exists to prevent. So the dispatch
 * checks for a pending conflict FIRST, independent of readOnly: once flagged,
 * a conflict only ever clears via an explicit keep/reload resolution, never by
 * a readOnly reopen or a subsequent watcher tick.
 *
 * Tandem's own saves are filtered
 * out before this callback by the file-watcher's two-layer self-write defense:
 * the arrival-time `suppressNextChange` counter swallows the first N events,
 * and a delivery-time content fingerprint (`recordSelfWrite`) catches any that
 * leak past it. Two corrections to what this comment used to claim (#1749).
 * The counter does not swallow "the rename events" on the POSIX path at all:
 * `rearmWatch` CLEARS it after every self-write, because the write replaced the
 * inode and the old handle never saw its own events — so on POSIX the
 * fingerprint is the only layer between a self-write echo and a reload. And
 * NTFS does not fire "~2 change events per atomic rename": measured on Node 24,
 * a `fs.promises` self-write delivers `rename, rename, change` and a
 * synchronous temp write `rename, rename` — never a lone `change`. A
 * genuinely-changed file still reaches here — the fingerprint skips only bytes
 * identical to what Tandem just wrote. See file-watcher.ts.
 *
 * A failed INITIAL arm is no longer swallowed by the catch below: `watchFile`
 * does not throw, and notifies the user itself when `fs.watch` refuses the
 * path. That matters most for save-as, whose target is deliberately unconfined
 * (network shares, external drives) — exactly where `fs.watch` is unsupported
 * or returns EPERM/ENOSPC/EMFILE — and nothing re-arms after an open, so a
 * silent failure there is permanent for the document's lifetime. The catch
 * below covers the rest of this body.
 */
export function wireFileWatcher(id: string, filePath: string, format: string): void {
  try {
    let busyRetries = 0;
    /** Counts this watcher's events, so a slow one can tell that it is no longer the latest. */
    let deliveries = 0;
    // A close and reopen at the same path arms a new watch: the old one's reruns stop (#2610
    // review). A call for a path already watched keeps that watch's callback, and its generation.
    let generation = watcherGeneration.get(id) ?? 0;
    const fresh = !isWatched(filePath);
    if (fresh) watcherGeneration.set(id, (generation = ++generations));
    // `rerun`: a deferred delivery or a retry, which may outlive this watcher
    // (a rename unwatches the old path and keeps the id), so it first checks
    // the document still lives at this path (#2610 review).
    const onChange = async (rerun = false): Promise<void> => {
      const doc = getDocument(id);
      if (!doc) return; // closed between arrival and delivery (or already evicted)
      const isGone = (wasOpen: boolean) => wasOpen && goneFrom(id, filePath, generation);
      if (isGone(rerun)) return;
      // The Y.Doc read when asked: Hocuspocus can swap it during the reload's
      // parse, and edits typed since live in the new one (#2610 review).
      const live = () => getDocument(id) ?? doc;
      const registered = getOpenDocs().has(id);
      // An unregistered id keeps the old `!undefined` answer: flag rather than
      // reload, the non-destructive direction when we cannot tell the tier.
      // Asked again after the reload's parse (#2610), which can take seconds.
      const holdsEdits = () => {
        const openDoc = getOpenDocs().get(id);
        return (
          readPendingConflict(live()) !== undefined ||
          (isDirty(id) && (openDoc === undefined || mayHoldUnsavedWork(openDoc)))
        );
      };
      const delivery = deliveries;
      // Closed, or a later event has arrived, which judges the file instead.
      const outdated = () => delivery !== deliveries || isGone(registered);
      const version = await readVersionForEvent(id, filePath);
      if (outdated()) return;
      if (isNoEdit(id, live(), version)) return;
      // Now, not on arrival: a source-view commit that began during the read must see it.
      externalChangeAt.set(id, Date.now());
      const flag = () => {
        askedAbout(id, outdated() ? null : version);
        flagExternalConflict(id, live(), filePath, {
          kind: "external-edit",
          diskChanged: true,
          detectedAt: Date.now(),
        });
      };
      try {
        if (holdsEdits()) {
          flag();
          return;
        }
        // Another reload holds the guard: run this delivery when it releases
        // (#2610 review), rather than drop a write the holder never read.
        // Skipped when the holder's own save has replaced the change since.
        if (isReloadInProgress(id)) {
          const at = Date.now();
          deferDelivery(id, filePath, generation, async () => {
            if (!(await selfWroteSince(filePath, at))) await onChange(true);
          });
          return;
        }
        // #1641: the return value is the claim's warrant. `reloadFromDisk`
        // yields false when a concurrent reload holds the guard, and this
        // callback used to discard that and toast anyway — telling the user a
        // reload happened for a pass that did nothing, sometimes while the
        // in-flight reload was still mid-transaction. Both callers of
        // `reloadFromDisk` in `documents/reload-family.ts` already gated on this value;
        // this was the only one that did not.
        //
        // What suppression costs, stated precisely rather than as "nothing",
        // because the guard has FOUR holders and they do not all toast:
        // a sibling watcher pass and `resolveExternalConflict` push their own
        // reload toast, so the user still hears about it; `restoreDocumentFromBackup`
        // pushes a restore toast that never mentions the external edit; and
        // `reloadDocumentFromMarkdown` (which takes the guard directly, across
        // a clear+repopulate and a disk save) pushes no reload toast at all.
        // A delivery that finds the guard held now waits for its release
        // (`deferredDeliveries`, #2610 review); only a guard taken between that
        // check and this call still drops one. The staleness itself is pre-existing — master skipped the
        // reload too and merely lied about it — and the save guard still
        // catches the consequence, since the reload records the PRE-write
        // mtime as the baseline. Only the false claim is gone.
        if (!(await reloadFromDisk(id, filePath, format, { abortIf: holdsEdits }))) {
          if (holdsEdits()) flag();
          return;
        }
        pushNotification({
          id: generateNotificationId(),
          type: "file-reloaded",
          severity: "info",
          message: `File changed on disk — reloaded: ${path.basename(filePath)}`,
          documentId: id,
          dedupKey: `reload:${id}`,
          timestamp: Date.now(),
        });
      } catch (err) {
        if (getOpenDocs().get(id) === undefined) return; // closed during the reload
        console.error("[FileWatcher] reloadFromDisk failed for %s:", filePath, err);
        // A refusal after a parse of seconds (#2610 review): edits typed during
        // it get the conflict banner, as they would had the reload not run, and
        // a size refusal still says why, since the banner's Reload will repeat it.
        if (holdsEdits()) {
          flag();
          if (!isTooLargeError(err)) return;
        }
        // Retryable, a bounded number of times, before telling the user (#2610
        // review): a full parse queue or the restore budget (in 2 s), or a
        // Y.Doc Hocuspocus swapped in during the parse (now, against the new
        // one). At shutdown the parser keeps refusing, and the retries run out.
        else if (retryLater(err)) return;
        notifyReloadFailed(id, filePath, err);
      }
    };
    const retryLater = (err: unknown): boolean => {
      if (!retryable(err) || busyRetries >= MAX_BUSY_RETRIES) return false;
      busyRetries++;
      const retry = () =>
        onChange(true).catch((e: unknown) =>
          console.error("[FileWatcher] reload retry failed for %s:", filePath, e),
        );
      setTimeout(retry, isBusy(err) ? BUSY_RETRY_MS : 0).unref();
      return true;
    };
    // A fresh delivery gets the full retry budget (#2610 review).
    const deliver = (): Promise<void> => {
      busyRetries = 0;
      deliveries++;
      // Self-writes are filtered before this callback, so this is another program's doing: an
      // Overwrite approval no longer covers the file. An attribute alone counts here, as asking
      // once more is the safe side. Not on a rerun, which comes after (#2610).
      revokeOverwriteApproval(id);
      return onChange();
    };
    if (fresh) deliverers.set(id, deliver);
    watchFile(filePath, deliver);
  } catch (err) {
    console.error("[FileWatcher] wireFileWatcher failed for %s:", filePath, err);
  }
}

/**
 * The event was about an attribute alone (Read-only, a mode, a sync program's
 * flag). Only when the next save would be accepted too: refused for a newer
 * modified time, it needs the banner to say why.
 */
function isNoEdit(id: string, doc: Y.Doc, version: DiskVersion | null): boolean {
  if (version === null || !standsOn(id, version.hash)) return false;
  const savedAt = doc.getMap(Y_MAP_DOCUMENT_META).get(Y_MAP_SAVED_AT_VERSION);
  return !changedOnDiskSince(version.mtimeMs, savedAt);
}

/**
 * The user is being asked about `version`, so its next event is no news. Null
 * when it could not be read, or a later event has arrived: the banner is about
 * that one by now.
 */
function askedAbout(id: string, version: DiskVersion | null): void {
  if (version) setBase(id, version.hash);
  else forgetBase(id);
}

/**
 * Tell the user a watcher reload failed. A reload refused for size (#1982)
 * gets its own notice and NO conflict flag from here: only a clean document
 * reaches the reload, and a flag would offer Keep (overwriting the new file)
 * and claim unsaved edits it does not have. (Edits typed during a slow parse
 * are flagged by the caller, which then sends this notice too, #2610.) The save guard holds the disk meanwhile —
 * the refused reload never moved the saved baseline, so the file's newer mtime
 * skips every save until the user reloads or reopens.
 */
function notifyReloadFailed(id: string, filePath: string, err: unknown): void {
  const tooLarge = isTooLargeError(err);
  pushNotification({
    id: generateNotificationId(),
    type: "general-error",
    severity: "warning",
    message: tooLarge
      ? `${path.basename(filePath)} changed on disk. ${err.message}`
      : `Failed to reload ${path.basename(filePath)} from disk`,
    documentId: id,
    dedupKey: tooLarge ? `reload-too-large:${id}` : `reload-error:${id}`,
    timestamp: Date.now(),
  });
}

/** The file still holds what a restore checked and wrote. */
function sameContent(source: string | Buffer, read: string | Buffer): boolean {
  if (typeof source === "string" || typeof read === "string") return source === read;
  return source.equals(read);
}

const MAX_BUSY_RETRIES = 5;
const BUSY_RETRY_MS = 2_000;

function isBusy(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === "PARSE_BUSY";
}

/**
 * The document is no longer open at this path: closed, or registered under
 * another one (a rename kept its id). A rerun outlives its watcher (#2610 review).
 */
function goneFrom(id: string, filePath: string, generation: number): boolean {
  const entry = getOpenDocs().get(id);
  if (entry === undefined || watcherGeneration.get(id) !== generation) return true;
  return path.resolve(entry.filePath) !== path.resolve(filePath);
}

/** The latest watch armed per document, which a rerun must belong to. */
const watcherGeneration = new Map<string, number>();
let generations = 0;

/** A closed document's watcher state (#2610 review): its reruns stop, and nothing is kept. */
export function forgetWatcher(id: string): void {
  watcherGeneration.delete(id);
  externalChangeAt.delete(id);
  deliverers.delete(id);
}

/** Busy, or its Y.Doc was swapped during the parse (`reloadTargetLost`). */
function retryable(err: unknown): boolean {
  return isBusy(err) || (err as { code?: unknown } | null)?.code === "RELOAD_IN_PROGRESS";
}
