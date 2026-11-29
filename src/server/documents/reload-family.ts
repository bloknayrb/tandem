/**
 * The reload family: replacing the content of an ALREADY-open document.
 *
 * Everything that OPENS a document moved to `documents/open.ts` in ADR-034
 * Unit 7a. What is left here are the three entries that take a document which
 * is already in the registry and swap its content out from under itself:
 *
 *   - `reloadDocumentFromMarkdown` — from a user-supplied markdown string
 *     (raw-source view/edit), via `routes/document-reload.ts`.
 *   - `restoreDocumentFromBackup` — from a pre-overwrite snapshot, via
 *     `routes/backups.ts` and `mcp/docx-apply.ts`.
 *   - `resolveExternalConflict` — keep-or-reload after an external write, via
 *     `routes/external-conflict.ts`.
 *
 * They are grouped by what they do, not by where they were written: each one
 * decides what the on-disk truth is and makes the Y.Doc match it.
 *
 * **Unit 7c settled where they live, and this is it.** They were the last
 * three entries in `mcp/file-opener.ts`; that module is now deleted, with no
 * re-export shim, because nothing under `src/` needs one and a shim no code
 * imports is a second name for one thing.
 *
 * Two placements were rejected, and the reasons are the contract:
 *
 *   - **Not `watcher.ts`.** All three sit on the far side of the watcher's
 *     concurrent-reload guard. Folding them in would turn `acquireReloadGuard`
 *     / `releaseReloadGuard` from a published contract with named external
 *     callers into an implementation detail nobody outside that file can see
 *     used wrongly. The watcher owns the watch loop and the disk-initiated
 *     `reloadFromDisk`; these three are CALLER-initiated and acquire its guard.
 *   - **Not `open.ts`.** Replacing the content of an already-open document is
 *     the opposite of opening one; merging them would undo Unit 7a.
 *
 * `tests/server/documents-open.test.ts` names the four modules that may import
 * this one and the symbols each may take, so a fifth consumer is a test failure
 * rather than a quiet regrowth.
 */

import fs from "fs/promises";
import path from "path";
import {
  Y_MAP_DOCUMENT_META,
  Y_MAP_EXTERNAL_CONFLICT,
  Y_MAP_SAVED_AT_VERSION,
} from "../../shared/constants.js";
import { withInternal } from "../../shared/origins.js";
import { generateNotificationId } from "../../shared/utils.js";
import {
  acknowledgeKeptEdits,
  docBackupSnapshotPath,
  docxSidecarBackupPath,
  markSnapshotNewest,
  snapshotBeforeFirstWrite,
  snapshotKind,
} from "../file-io/doc-backup.js";
import { atomicWrite, atomicWriteBuffer } from "../file-io/index.js";
import { restoreBom } from "../file-io/line-endings.js";
import { rearmWatch, recordSelfWrite, suppressNextChange } from "../file-watcher.js";
import { canSaveToDisk, saveDocumentToDiskRetryingLock } from "../mcp/document-service.js";
import { pushNotification } from "../notifications.js";
import { resolveAppDataDir } from "../platform.js";
import { getDocument, getOrCreateDocument } from "../yjs/provider.js";
import { wireAnnotationStore } from "./annotation-wiring.js";
import { ensureAutoSave } from "./autosave.js";
import { readPendingConflict } from "./conflict.js";
import {
  captureAtSwap,
  type KeepActor,
  type KeptBackup,
  keepUnsavedEdits,
  keptAfterSwap,
  notifyUnsavedEditsKept,
  reportKeptBackupOnFailure,
  unsavedEditsOf,
} from "./keep-unsaved.js";
import { clearAndReload } from "./populate.js";
import { broadcastOpenDocs, getOpenDocs } from "./registry.js";
import { remapEnvelopeWins } from "./reload-remap.js";
import { assertFileWithinSizeLimit, assertRestoreFits } from "./sync-state-cap.js";
import {
  acquireReloadGuard,
  isReloadInProgress,
  releaseReloadGuard,
  reloadFromDisk,
} from "./watcher.js";

/**
 * Replace an open document's content from a user-supplied markdown string
 * (raw-markdown source view/edit, #1021).
 *
 * Mirrors the force-reload lifecycle (`clearAndReload`) but sources content from
 * the passed string instead of disk, and leaves the doc DIRTY so the new content
 * is persisted to disk. The annotation map is kept and every record remapped onto
 * the committed text inside the content swap (#2269): a record follows its text,
 * and one whose text was changed or deleted is detached (`degraded`). For a
 * file-backed document the durable envelope is then re-merged, and any record
 * whose envelope copy wins is remapped the same way — same contract as
 * `tandem_open force:true`. A scratchpad has no envelope and needs nothing more.
 *
 * Throws coded errors the routes map to HTTP status:
 *  - NO_DOCUMENT        — not currently open
 *  - UNSUPPORTED_FORMAT — only .md documents have an editable markdown source
 *  - READ_ONLY          — a read-only .md (e.g. CHANGELOG) must not be replaced
 *  - RELOAD_IN_PROGRESS — a concurrent reload (file-watcher or source edit) holds the guard
 */
export async function reloadDocumentFromMarkdown(id: string, markdown: string): Promise<void> {
  const existing = getOpenDocs().get(id);
  if (!existing) {
    throw Object.assign(new Error("Document is not open."), { code: "NO_DOCUMENT" });
  }
  if (existing.format !== "md") {
    throw Object.assign(new Error("Only .md documents support source editing."), {
      code: "UNSUPPORTED_FORMAT",
    });
  }
  if (existing.readOnly) {
    throw Object.assign(new Error("Document is read-only."), { code: "READ_ONLY" });
  }

  // Refuse while an external conflict is unresolved (#1238). `clearAndReload`
  // below deletes the flag and re-baselines SAVED_AT_VERSION, so committing
  // would resolve the conflict silently — in the "keep" direction — and the
  // save that follows would overwrite the external change with no notice at
  // all. The source-view textarea is also stale by then: its content came from
  // a `documentId`-keyed fetch that never re-runs when the server replaces the
  // Y.Doc, so a user who had already chosen "Reload from file" would have that
  // choice reversed by their own commit. SourceView renders this inline and
  // keeps the draft, so exiting source view to answer the banner is a working
  // exit.
  const doc = getDocument(id) ?? getOrCreateDocument(id);
  if (readPendingConflict(doc)) {
    throw Object.assign(
      new Error(
        "This file changed on disk while you had unsaved edits. Leave source view and choose Keep or Reload before applying markdown changes.",
      ),
      { code: "EXTERNAL_CONFLICT" },
    );
  }
  // Captured RAW (not narrowed), immediately after the check above with no
  // await between — so this is the map's exact value at the moment we
  // confirmed no conflict was pending (undefined, given the throw above).
  // Passed through to clearAndReload as a guard (#1238 review finding):
  // `prepareContent` inside clearAndReload does real async work (markdown
  // parse), and a genuine external write can land during that gap and flag a
  // NEW conflict via the file watcher. clearAndReload's delete of
  // Y_MAP_EXTERNAL_CONFLICT must only fire if the map still holds this exact
  // value by the time the transact runs — otherwise it would silently wipe a
  // conflict this reload never saw. Same identity-comparison pattern as
  // reloadFromDisk's rawConflictBeforeReload guard.
  const rawConflictBeforeCommit = doc.getMap(Y_MAP_DOCUMENT_META).get(Y_MAP_EXTERNAL_CONFLICT);

  // Re-attach the file's UTF-8 BOM before the reparse (#1823). `GET
  // /api/document/raw` serves the source stripped of it, so the string arriving
  // here never carries one for a BOM file — and `loadMarkdown`'s
  // `stripAndRecordBom` re-derives the flag from exactly this string, so without
  // this the commit would silently rewrite the file without its BOM. Read BEFORE
  // `clearAndReload`, which is where the flag is overwritten. Idempotent, so a
  // user who pasted a BOM of their own still gets exactly one.
  const committed = restoreBom(doc, markdown);

  // Serialize against the file-watcher reload path (which guards on the same
  // Set) so two clear+repopulate transactions never interleave on one Y.Doc.
  if (!acquireReloadGuard(id)) {
    throw Object.assign(new Error("A reload is already in progress for this document."), {
      code: "RELOAD_IN_PROGRESS",
    });
  }
  try {
    // markCleanAfter:false keeps the doc dirty — the repopulation bumps the
    // dirty version past savedVersion, so any concurrent autosave's
    // markCleanIfUnchanged(snapshot) sees a newer version and won't clear-to-
    // clean against stale content (#851 mechanism).
    const { filePath } = existing;
    const remap = await clearAndReload(id, doc, filePath, "md", existing, committed, {
      markCleanAfter: false,
      conflictGuard: { raw: rawConflictBeforeCommit },
    });
    // File-source docs re-wire the durable annotation store and persist the new
    // markdown to disk immediately. Scratchpads have no durable store and no
    // disk file — skip both; their annotations were remapped in place above.
    if (existing.source === "file") {
      // The merge persists the remapped map. Where the envelope's copy of a
      // record wins it instead, that copy holds pre-commit coordinates, and
      // `afterMerge` remaps it inside the merge transaction (#2269).
      await wireAnnotationStore(id, doc, filePath, {
        afterMerge: (ids) => remapEnvelopeWins(doc, remap, ids),
      });
      // Persist the new content to disk now. The only transient skip reachable
      // here is the per-doc autosave lock (`savingDocs`) being held by a
      // concurrent 60s autosave at this instant — every other skip reason is
      // excluded (source is "file", not read-only, .md is save-eligible, the
      // doc is open, the just-set savedAt baseline rules out the external-
      // modification guard, and the guard at the top of this function plus
      // clearAndReload's flag delete rule out the #1238 conflict gate). So
      // retry briefly to close the window where this route would report
      // success while disk still holds the pre-edit bytes (#1021 review
      // SHOULD-FIX). If still skipped after the retries, the doc is left dirty
      // (markCleanAfter:false) and the next autosave persists it — which is
      // sound precisely BECAUSE no conflict can be pending here; with one
      // pending, #1238 blocks autosave and that fallback would not fire.
      //
      // One standing skip is reachable since #2273: a file read-only on disk.
      // The save has already raised the prompt that decides it, so the retry
      // helper returns it at once and the edits stay dirty in memory.
      const saved = await saveDocumentToDiskRetryingLock(id, "manual");
      if (saved.status === "error") {
        // The disk write failed (saveDocumentToDisk already pushed a save-error
        // notification). The Y.Doc reload succeeded and the doc is left dirty,
        // so autosave will keep retrying — don't fail the in-memory reload.
        console.error(
          "[Tandem] reloadDocumentFromMarkdown: disk save failed for %s: %s",
          id,
          saved.reason,
        );
      }
    }
    broadcastOpenDocs();
    ensureAutoSave();
  } finally {
    releaseReloadGuard(id);
  }
}

/** Formats restorable from pre-overwrite doc-backups. .docx joined .md/.txt once
 *  the binary save path also snapshots before overwriting; the snapshot module
 *  is format-agnostic (raw bytes), so a .docx snapshot restores byte-identical. */
const RESTORE_FORMATS = new Set(["md", "txt", "docx"]);

/**
 * Read the `{name}.backup.docx` sidecar, refusing anything that is not a plain
 * regular file Tandem could have written.
 *
 * Open the sidecar WITHOUT following symlinks, and read from that handle. The
 * check and the read are then the same syscall, which is what makes this safe
 * rather than merely checked. A plain `fs.readFile` here — the shape the
 * snapshot branch can use, because snapshots live in a directory only Tandem
 * writes — re-opens the vulnerability this block exists to close.
 *
 * `access` — what this used to do — follows links, so a link planted here read
 * as a present backup, `copyFile` read THROUGH it, and the size check compared
 * the link's target against the file it had just written from that same
 * target: identical by construction, so it verified. The user's document was
 * silently replaced by an attacker-chosen file and the tool reported
 * "Restored ... from backup."
 *
 * An `lstat`-then-`copyFile` pair fixes the steady state and leaves the race: a
 * link planted between the two is still followed. Opening with O_NOFOLLOW
 * closes that, because there is no window between deciding and reading.
 *
 * **A symlink is not the only thing that can sit at that path, and refusing
 * only symlinks is not enough.** The sidecar name is beside the user's
 * document, so the same local process that can plant a link there can plant a
 * FIFO — and `open(O_RDONLY)` on a FIFO *blocks until a writer appears*, which
 * is not an error and never returns. Each such call parks one libuv threadpool
 * thread; four park the whole pool and every other file operation in the
 * process stops. So the open carries **O_NONBLOCK** (a no-op for regular
 * files, and what makes a FIFO open return immediately instead of hanging) and
 * the handle is **fstat**ed for `isFile()` before a byte is read. That check
 * covers a directory (which would otherwise surface as a bare unmapped EISDIR
 * from the read) and every device node in one predicate.
 *
 * `fstat` on the OPEN HANDLE, never a second `stat` of the path: the handle is
 * the thing about to be read, so there is no window for a swap between the
 * verdict and the read. The sibling LIST path (`docxSidecarEntry` in
 * `mcp/docx-apply.ts`) can use a plain `lstat` because it only decides whether
 * to *name* the file.
 */
// Safe FS sink (CodeQL js/path-injection): `backupPath` is never caller-named.
// It is either the open document's own registry path with a fixed
// `.backup.docx` suffix (`docxSidecarBackupPath`) or `docBackupSnapshotPath`'s
// join of the app-data root, the path hash and a `path.basename()`-sanitized
// snapshot name — CodeQL traces the document path back to `tandem_open` and
// reports the read here as the same class as the accepted #1654 register entry.
async function readDocxSidecarBytes(backupPath: string): Promise<Buffer> {
  const refusal = (clause: string, code: string) =>
    Object.assign(
      new Error(`${path.basename(backupPath)} ${clause} Refusing to restore through it.`),
      { code },
    );
  const symlinkRefusal = () =>
    refusal("is a symbolic link, not a backup Tandem wrote.", "BACKUP_SYMLINK");
  // O_NOFOLLOW is POSIX-only; on Windows the constant is undefined and `open`
  // has no equivalent flag, so there the leaf check falls back to `lstat` below
  // and the race remains. Creating a symlink on Windows needs a privilege that
  // is not granted by default, which is the reason this is an acceptable
  // asymmetry rather than a silent gap — but it IS an asymmetry, so it is
  // written down.
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  // O_NONBLOCK is what keeps a planted FIFO from parking this call — and the
  // libuv thread running it — forever. It is defined on POSIX only and has no
  // effect on a regular file, so it costs nothing on the healthy path.
  const nonBlock = fs.constants.O_NONBLOCK ?? 0;
  let handle: Awaited<ReturnType<typeof fs.open>>;
  try {
    handle = await fs.open(backupPath, fs.constants.O_RDONLY | noFollow | nonBlock);
  } catch (err) {
    // O_NOFOLLOW turns "it is a symlink" into ELOOP at open time. That is the
    // refusal, not an error — report it as one the caller can act on rather
    // than as a Tandem fault.
    if ((err as NodeJS.ErrnoException).code === "ELOOP") throw symlinkRefusal();
    throw err;
  }
  try {
    if (noFollow === 0 && (await fs.lstat(backupPath)).isSymbolicLink()) throw symlinkRefusal();
    if (!(await handle.stat()).isFile()) {
      throw refusal(
        "is not a regular file — Tandem's sidecar is a plain file, and a FIFO or " +
          "directory at that path is not one it wrote.",
        "BACKUP_NOT_A_FILE",
      );
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

export interface RestoreBackupResult {
  message: string;
  /** Absolute path of the snapshot file the content was restored from. */
  restoredFrom: string;
  /** Absolute path of the document that was restored. */
  filePath: string;
  /**
   * Set when `keepUnsavedEdits` was asked for and the document held unsaved
   * edits the restore discarded: the backup now holding them (ADR-057).
   */
  unsavedEditsKept?: KeptBackup;
}

/**
 * Restore an open document from one of its two on-disk backup namespaces,
 * selected by exact-basename match on `backupName`: a pre-overwrite snapshot
 * under `{APP_DATA}/doc-backups/` (#1086 — written by
 * `snapshotBeforeFirstWrite`, see `file-io/doc-backup.ts`), or, for a .docx,
 * the `{name}.backup.docx` sidecar `tandem_applyChanges` writes beside the
 * document. The namespaces cannot collide (`SNAPSHOT_TAIL_RE` vs the fixed
 * sidecar suffix), and the sidecar is derived from the document's own path
 * rather than taken from the caller.
 *
 * Routes through the file-watcher reload lifecycle (`reloadFromDisk`) rather
 * than writing bytes under an open document: annotations survive and re-anchor
 * (withReload-tagged clear+repopulate + range refresh + textSnapshot
 * relocation), event-queue observers reattach, and the doc is marked clean.
 * The disk write itself is wrapped in `suppressNextChange` so the watcher
 * doesn't misread Tandem's own restore write as an external edit (which would
 * double-reload and toast "File changed on disk").
 *
 * Throws coded errors the callers map to MCP / HTTP responses:
 *  - NO_DOCUMENT         — not currently open
 *  - INVALID_PATH        — upload:// / scratchpad source (no on-disk backups)
 *  - UNSUPPORTED_FORMAT  — not a .md/.txt document
 *  - READ_ONLY           — read-only docs must not be overwritten
 *  - RELOAD_IN_PROGRESS  — a concurrent reload holds the per-doc guard
 *  - FILE_NOT_FOUND      — `backupName` is not an existing snapshot for this doc
 *  - BACKUP_SYMLINK      — the resolved .docx sidecar is a symbolic link
 *  - BACKUP_NOT_A_FILE   — it is a FIFO, directory or other non-regular file
 */
export async function restoreDocumentFromBackup(
  id: string,
  backupName: string,
  opts?: {
    /**
     * Keep the document's unsaved edits as a backup before the restore
     * discards them (ADR-057). Passed by `tandem_restoreBackup` alone. A backup
     * that cannot be kept throws `BACKUP_FAILED` before the file is written.
     */
    keepUnsavedEdits?: boolean;
    /**
     * Who asked (`KeepActor`). `user` is the editor's Version history: no
     * Claude-voiced notice, and what it keeps is not recorded as unseen (it
     * is no news to the user, so it raises no kept-edits banner). Default
     * `claude`.
     */
    actor?: KeepActor;
  },
): Promise<RestoreBackupResult> {
  const actor: KeepActor = opts?.actor ?? "claude";
  const existing = getOpenDocs().get(id);
  if (!existing) {
    throw Object.assign(new Error("Document is not open."), { code: "NO_DOCUMENT" });
  }
  if (existing.source !== "file") {
    throw Object.assign(new Error("Uploaded documents and scratchpads have no on-disk backups."), {
      code: "INVALID_PATH",
    });
  }
  if (!RESTORE_FORMATS.has(existing.format)) {
    throw Object.assign(
      new Error(
        `Backup snapshots exist only for .md/.txt/.docx documents (this is ${existing.format}).`,
      ),
      { code: "UNSUPPORTED_FORMAT" },
    );
  }
  if (existing.readOnly) {
    throw Object.assign(new Error("Document is read-only."), { code: "READ_ONLY" });
  }
  // Check the guard BEFORE writing to disk — if a file-watcher reload is
  // mid-flight, reloadFromDisk below would silently skip and leave the Y.Doc
  // holding pre-restore content while disk holds the snapshot bytes.
  if (isReloadInProgress(id)) {
    throw Object.assign(new Error("A reload is already in progress for this document."), {
      code: "RELOAD_IN_PROGRESS",
    });
  }

  const appDataDir = resolveAppDataDir();
  // .docx snapshots are raw ZIP bytes — a utf-8 round-trip would corrupt them,
  // so read/write them as a Buffer (mirrors the binary branch in reloadFromDisk).
  const isDocx = existing.format === "docx";
  // Two namespaces, one exact-basename decision. The sidecar path is derived
  // from the document's own filePath, so `backupName` selects between the
  // namespaces and never contributes a path component to either.
  const sidecarPath = isDocx ? docxSidecarBackupPath(existing.filePath) : null;
  const useSidecar = sidecarPath !== null && backupName === path.basename(sidecarPath);
  const snapshotPath = useSidecar
    ? sidecarPath
    : docBackupSnapshotPath(existing.filePath, appDataDir, backupName);
  if (!snapshotPath) {
    throw Object.assign(new Error(`"${backupName}" is not a valid backup snapshot name.`), {
      code: "FILE_NOT_FOUND",
    });
  }
  let content: string | Buffer;
  try {
    await assertFileWithinSizeLimit(snapshotPath, existing.filePath); // #1982: before the read
    if (useSidecar) {
      content = await readDocxSidecarBytes(snapshotPath);
    } else {
      content = isDocx ? await fs.readFile(snapshotPath) : await fs.readFile(snapshotPath, "utf-8");
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw Object.assign(
        new Error(
          `Backup "${backupName}" not found for ${path.basename(existing.filePath)}. ` +
            "Call tandem_restoreBackup without `backup` to list available snapshots.",
        ),
        { code: "FILE_NOT_FOUND" },
      );
    }
    throw err;
  }

  const keepEdits = opts?.keepUnsavedEdits === true;
  // ADR-057: keep the unsaved edits this restore would discard FIRST, so every
  // refusal (`BACKUP_FAILED`: the serializer, a failed write, the size cap)
  // comes before anything is written or pruned — the disk snapshot below
  // included. Edits typed during the awaits below are read again at the
  // reload's swap.
  const restoreDoc = getOrCreateDocument(id);
  const editsBefore = keepEdits ? unsavedEditsOf(id, restoreDoc, existing) : null;
  const incoming = typeof content === "string" ? content : undefined;
  // The snapshot being restored is protected from both kinds' prunes: it is
  // the version this restore writes back, and pruning it would leave that
  // version on disk alone, for the next overwrite to destroy.
  const protect = useSidecar ? undefined : backupName;
  const keptBefore =
    editsBefore !== null
      ? await keepUnsavedEdits(existing.filePath, editsBefore, incoming, protect, actor)
      : undefined;

  // Preserve the CURRENT on-disk bytes before overwriting them, so a restore
  // is itself reversible (never throws — a skip or snapshot failure must not
  // block the restore). Every restore, not only the run's first overwrite
  // (ADR-057): after a Claude force-open the bytes on disk can be an external
  // version an earlier autosave's once-per-run snapshot never saw, and a
  // restore picked by name from the Version history is undone from that list.
  await snapshotBeforeFirstWrite(existing.filePath, {
    appDataDir,
    documentId: id,
    ignoreRunGate: true,
    ...(protect !== undefined ? { protect } : {}),
  });
  // The edits were kept before that disk snapshot; make them the newest backup
  // again, so they list first. The reported time is the one the listing will
  // show.
  if (keptBefore) {
    const markedAt = await markSnapshotNewest(existing.filePath, appDataDir, keptBefore.name);
    if (markedAt !== undefined) keptBefore.timestamp = markedAt;
  }
  const swap = keepEdits ? captureAtSwap(id, existing) : undefined;
  // Whether anything the edits lived in has changed yet: the file once the
  // write lands, the document once the swap runs. A failure before either
  // discards nothing, so it reports no backup.
  // The awaits above (the backups) are long enough for the tab to be closed —
  // `POST /api/close` is not queued. Writing now would overwrite the file of a
  // document no longer open and recreate its Y.Doc in `reloadFromDisk`; refuse
  // instead, naming any backup already kept (the close may have dropped the
  // edits it holds).
  if (getOpenDocs().get(id) !== existing) {
    throw reportKeptBackupOnFailure(
      Object.assign(new Error("Document was closed while it was being restored."), {
        code: "NO_DOCUMENT",
      }),
      id,
      existing.filePath,
      "restore",
      keptBefore,
      { actor },
    );
  }
  let fileWritten = false;
  try {
    // #1310: validate BEFORE the write, not during the reload below.
    //
    // The ordering is the whole point. `reloadFromDisk` is where `adapter.parse` — and therefore the
    // size gate — would otherwise run, and that is AFTER `atomicWriteBuffer` has already committed
    // these bytes to disk. A refusal at that point would leave the rejected archive on disk, the
    // Y.Doc still holding pre-restore content, and the `savedAtVersion` baseline below never updated
    // — the exact split this function's own comments describe as making the autosave
    // external-modification guard misfire. Snapshots can predate this gate, so restoring an old
    // hostile file reaches that ordering by an ordinary route, not a contrived one.
    // #1982 adds the file and sync-state limits to the same pre-write check.
    await assertRestoreFits(restoreDoc, existing, content);

    // Inner try/finally wrapping exactly the suppress/write/record triple
    // (#1749). On POSIX this write is a tmp+rename that replaces the inode, so
    // without the re-arm the restore would kill this document's own watcher; and
    // without the `finally` a throw from the write would leave the arrival
    // counter armed for 2 s on a live watcher, swallowing the next external
    // atomic save. The two arms are one triple, so one `try` covers both.
    try {
      suppressNextChange(existing.filePath);
      if (isDocx) {
        // atomicWriteBuffer preserves the ZIP byte-for-byte; reloadFromDisk below
        // re-parses it and re-injects Word comments idempotently via adapter.apply.
        await atomicWriteBuffer(existing.filePath, content as Buffer);
      } else {
        await atomicWrite(existing.filePath, content as string);
      }
      fileWritten = true;
      // Content backstop for the watcher: the restore write's own `change`-event
      // echo can leak past the single suppressNextChange (NTFS fires ~2 events).
      // The direct reloadFromDisk below does the intended re-anchor; this stops the
      // leaked echo from triggering a SECOND, spurious reload + "file changed" toast.
      // It MUST stay ahead of `rearmWatch`: the re-arm clears the suppression
      // counter, so this fingerprint is the only layer left.
      recordSelfWrite(existing.filePath, content);
    } finally {
      rearmWatch(existing.filePath);
    }
    // Kept edits a banner may be pointing at are in the file now, whoever
    // restored them, and stay there if the reload below fails. Before any
    // notice goes out, so a client re-reading on it finds them seen. (The
    // Version history's own keeps were never unseen.) Best-effort: the
    // restore does not depend on it.
    if (snapshotKind(backupName) === "unsaved" && !useSidecar) {
      await acknowledgeKeptEdits(existing.filePath, appDataDir, [backupName]).catch(
        (ackErr: unknown) =>
          console.error("[Restore] could not mark %s as seen:", backupName, ackErr),
      );
    }
    // The early reloadInProgress check above closes the common case, but a
    // watcher reload can still start during the awaits since that check. A
    // silent skip here would report success while the Y.Doc still holds
    // pre-restore content — surface it as the same coded error instead.
    const reloaded = await reloadFromDisk(
      id,
      existing.filePath,
      existing.format,
      swap ? { atSwap: swap.capture } : undefined,
    );
    if (!reloaded) {
      throw Object.assign(
        new Error(
          "A concurrent reload interrupted the restore. The backup bytes are on disk — retry to reload the document.",
        ),
        { code: "RELOAD_IN_PROGRESS" },
      );
    }
  } catch (err) {
    // Nothing changed yet (the write itself failed): rethrow as is, without
    // telling anyone their edits may be gone.
    if (!fileWritten && !swap?.fired) throw err;
    // A failure after the swap: edits typed during the awaits were read at the
    // swap but not yet kept, and they are gone from the document now.
    const kept = await keptAfterSwap(existing.filePath, swap, editsBefore, keptBefore, {
      incoming,
      protect,
      actor,
    });
    throw reportKeptBackupOnFailure(err, id, existing.filePath, "restore", kept, { actor });
  }

  // The restored bytes are the new saved baseline. Without this, the autosave
  // external-modification guard (file mtime > savedAtVersion) would treat the
  // restore write as a foreign edit and skip every subsequent autosave. Same
  // withInternal-tagged metadata write as initSavedBaseline.
  const doc = getOrCreateDocument(id);
  const meta = doc.getMap(Y_MAP_DOCUMENT_META);
  withInternal(doc, () => meta.set(Y_MAP_SAVED_AT_VERSION, Date.now()));

  const unsavedEditsKept = keepEdits
    ? await keptAfterSwap(existing.filePath, swap, editsBefore, keptBefore, {
        incoming,
        protect,
        actor,
      })
    : undefined;

  if (unsavedEditsKept && actor === "claude") {
    // The kept-edits notice replaces the plain one: it says the same thing and
    // where the discarded edits went.
    notifyUnsavedEditsKept(id, existing.filePath, "restore", unsavedEditsKept);
  } else {
    pushNotification({
      id: generateNotificationId(),
      type: "file-reloaded",
      severity: "info",
      message: unsavedEditsKept
        ? `Restored ${path.basename(existing.filePath)} from backup. Your unsaved edits were kept as a backup.`
        : `Restored ${path.basename(existing.filePath)} from backup.`,
      documentId: id,
      dedupKey: `restore-backup:${id}`,
      timestamp: Date.now(),
    });
  }

  return {
    message: `Restored ${path.basename(existing.filePath)} from backup ${backupName}.`,
    restoredFrom: snapshotPath,
    filePath: existing.filePath,
    ...(unsavedEditsKept ? { unsavedEditsKept } : {}),
  };
}

/** What a resolve did beyond clearing the conflict (ADR-057, PR 3). */
export interface ResolveConflictResult {
  /** Reload: the unsaved edits it discarded, kept as a backup first. */
  unsavedEditsKept?: KeptBackup;
  /** Keep: whether the version on disk is held by a backup the next save cannot overwrite. */
  diskVersionKept?: boolean;
}

/**
 * Resolve a pending external-conflict (#1069). Invoked by
 * POST /api/external-conflict/resolve from the client banner.
 *
 * - "keep": keep the in-memory unsaved edits. Clears the flag and re-baselines
 *   Y_MAP_SAVED_AT_VERSION to the CURRENT disk mtime so the explicit-save
 *   external-modification guard unblocks — the user has explicitly accepted
 *   that their next save overwrites the external/disk version.
 * - "reload": reload from disk through the existing file-watcher reload
 *   lifecycle (annotations preserved + re-anchored; reloadFromDisk clears the
 *   flag and refreshes the baseline), keeping the unsaved edits it discards
 *   as a backup first unless `discardUnsavedEdits` (ADR-057, PR 3).
 * - "keep" also keeps the version on disk as a backup first, since the next
 *   save overwrites it.
 *
 * No-op success when no conflict is pending (double-click / stale banner race).
 *
 * `expectedDetectedAt` (optional, #1238 review finding — episode-identity
 * race): the `detectedAt` of the conflict episode the CLIENT saw when the
 * user clicked. Between the click and this call landing, a second external
 * write can have replaced the pending conflict with a DIFFERENT episode (a
 * new `detectedAt`) — the user saw conflict A, clicked "Keep"; before the
 * request lands, a write for conflict B arrives and replaces the flag.
 * Resolving whatever is CURRENTLY pending under A's semantics would silently
 * accept B's disk state as the new baseline, with the user never having seen
 * a banner for B. When supplied and it does not match the currently-pending
 * conflict, this is a no-op — same as the "no conflict pending" case above —
 * rather than resolving the wrong episode. Only checked when the caller
 * supplies it; omitting it (older/internal callers) keeps resolving whatever
 * is pending, same as before this check existed.
 *
 * Throws coded errors the route maps to HTTP status (NO_DOCUMENT).
 */
export async function resolveExternalConflict(
  id: string,
  choice: "keep" | "reload",
  expectedDetectedAt?: number,
  opts?: {
    /**
     * Reload without keeping the unsaved edits first: the banner's "Reload
     * anyway", offered only after a keep was refused (`BACKUP_FAILED`).
     */
    discardUnsavedEdits?: boolean;
  },
): Promise<ResolveConflictResult | undefined> {
  // path.basename eliminates directory components so CodeQL does not trace
  // user input (the request body's documentId, per handleResolveExternalConflict's
  // own comment) through Map.get(id) to existing.filePath FS sinks
  // (js/path-injection) — same technique as closeDocumentById. The actual FS
  // path used below (`existing.filePath`) always comes from the server-owned
  // OpenDoc registry, never from request input, regardless of `id`'s shape.
  const safeId = path.basename(id);
  const existing = getOpenDocs().get(safeId);
  if (!existing) {
    throw Object.assign(new Error("Document is not open."), { code: "NO_DOCUMENT" });
  }
  const doc = getDocument(safeId) ?? getOrCreateDocument(safeId);
  // Captured RAW (not narrowed) for the post-await identity checks below.
  const rawConflictBeforeResolve = doc.getMap(Y_MAP_DOCUMENT_META).get(Y_MAP_EXTERNAL_CONFLICT);
  if (rawConflictBeforeResolve === undefined) return undefined;
  // A second, synchronous read of the same map (no await since the raw read),
  // so it observes the identical value, narrowed.
  const pendingAtClick = readPendingConflict(doc);

  // Episode-identity check — see the doc comment above.
  if (expectedDetectedAt !== undefined && pendingAtClick?.detectedAt !== expectedDetectedAt) {
    return undefined;
  }

  const resolvedFilePath = path.resolve(existing.filePath);
  /** The live document's meta map (an `onLoadDocument` swap can replace the Y.Doc during an await). */
  const liveMeta = () => (getDocument(safeId) ?? doc).getMap(Y_MAP_DOCUMENT_META);
  /**
   * Still the episode this click was for. By `detectedAt`, not object
   * identity: a Y.Doc swapped in during an await decodes its own copy of the
   * same conflict (identity only where the value carries no `detectedAt`).
   */
  const sameEpisode = () => {
    const live = liveMeta().get(Y_MAP_EXTERNAL_CONFLICT);
    if (live === rawConflictBeforeResolve) return true;
    return (
      pendingAtClick !== undefined &&
      readPendingConflict(getDocument(safeId) ?? doc)?.detectedAt === pendingAtClick.detectedAt
    );
  };

  if (choice === "keep") {
    // Only re-baseline for a format that HAS a save path. The baseline exists
    // to unblock the external-modification guard on the next save; `.html` has
    // no next save (`saveDocumentToDisk` refuses it outright), so the write
    // would buy nothing and cost something: TabItem reads any
    // SAVED_AT_VERSION change as "saved", clearing the unsaved dot and
    // flashing a check on a document whose edits still exist only in memory
    // (#1238).
    const canSave = canSaveToDisk(existing.format);
    // A read-only document has no next save to overwrite the disk version.
    // Only a real file Tandem may save over has a disk version at risk: not a
    // read-only document (no next save), not an upload or scratchpad (no file).
    const keepDiskVersion = canSave && existing.readOnly !== true && existing.source === "file";
    // Safe FS sink (CodeQL js/path-injection): `resolvedFilePath` is derived
    // from `existing.filePath`, the OpenDoc registry's server-managed path
    // (only ever set by openFromDisk / resolveAndValidatePath / a validated
    // rename or save-as / an upload) — never raw request input.
    // `openFromUpload` is the fourth setter and the one this enumeration used
    // to omit: it registers a synthetic `upload://<uuid>/<name>` whose only
    // caller-controlled segment is reduced by `crossBasename` before it is
    // joined, and `isUploadPath` diverts that path from every fs sink anyway.
    // Same established false-positive class as document-service.ts's FS
    // sinks; dismiss per issue #1042.
    // Stat BEFORE the snapshot (as `reloadFromDisk` does): the baseline must
    // never be newer than the bytes the backup holds, or a write landing
    // between the two would pass the next save's mtime guard uncopied.
    const stat = canSave ? await fs.stat(resolvedFilePath).catch(() => null) : null;
    // When that stat failed (a transient read-lock), the baseline falls back
    // to this time, taken before the snapshot reads the file, never a later
    // stat: one after the read could carry a write the backup does not hold.
    const beforeSnapshot = Date.now();
    // ADR-057, PR 3: the next save overwrites the version on disk, so keep it
    // first, every time (the run's once-per-path gate is usually spent by an
    // earlier save). Warn and proceed on failure — the in-memory edits are the
    // newer data, the disk kind's contract — but say so: the module's own
    // warnings are latched once per run or per path.
    let diskVersionKept: boolean | undefined;
    if (keepDiskVersion) {
      const snap = await snapshotBeforeFirstWrite(existing.filePath, {
        appDataDir: resolveAppDataDir(),
        documentId: safeId,
        ignoreRunGate: true,
      });
      // No file on disk: no version to keep, nothing for a save to overwrite.
      if (snap !== "skipped-no-source") {
        diskVersionKept = snap === "written" || snap === "skipped-identical";
      }
    }
    const liveDoc = getDocument(safeId) ?? doc;
    let resolved = false;
    withInternal(liveDoc, () => {
      // Guarded, not unconditional (review finding): the awaits above were
      // async, so the file watcher could have flagged a NEWER conflict while
      // they were in flight. "Keep" only means "keep the edits I saw when I
      // clicked" — it must not also silently dismiss a conflict that arrived
      // after the click.
      if (sameEpisode()) {
        const meta = liveMeta();
        meta.delete(Y_MAP_EXTERNAL_CONFLICT);
        // Fallback when the file is transiently unreadable (e.g. a Word
        // read-lock): clearing the flag without re-baselining would hide the
        // banner while the external-modification guard kept blocking every
        // subsequent save until the document was closed and reopened.
        if (canSave) {
          meta.set(Y_MAP_SAVED_AT_VERSION, stat ? stat.mtimeMs : beforeSnapshot);
        }
        resolved = true;
      }
    });
    // Only once this click resolved its conflict does a next save exist to
    // warn about. Its own key: sharing the module's would replace that notice
    // (the size-cap one is run-wide) with this per-document one.
    if (resolved && diskVersionKept === false) {
      pushNotification({
        id: generateNotificationId(),
        type: "external-conflict",
        severity: "warning",
        message: `The version of ${path.basename(existing.filePath)} on disk could not be kept as a backup, so your next save will overwrite it without a copy.`,
        documentId: safeId,
        dedupKey: `keep-disk-backup:${safeId}`,
        timestamp: Date.now(),
      });
    }
    return diskVersionKept === undefined ? {} : { diskVersionKept };
  }

  // reloadFromDisk returns false (and leaves the flag untouched) when a
  // concurrent reload already holds `reloadInProgress` — in that case this
  // click didn't perform a reload, so don't claim it did. A user pressed a
  // button, though, so a skip is REPORTED rather than swallowed (#1663): HTTP
  // 200 with no toast reads as "nothing happened". The report lives here, not
  // in `reloadFromDisk`'s guard-fail branch, because the file-watcher caller's
  // silence on the same `false` is correct (the in-flight holder reports its
  // own reload) and the backup-restore caller already throws
  // RELOAD_IN_PROGRESS.
  const reportSkipped = (): void => {
    // `pushNotification` reaches every tab, including the one whose reload
    // won, so the wording must read correctly there too. Its own `dedupKey`
    // keeps it from coalescing with `reload:` or `external-conflict:`.
    pushNotification({
      id: generateNotificationId(),
      type: "external-conflict",
      severity: "warning",
      message: `Reload from file did not run for ${path.basename(existing.filePath)}: another reload of it was already in progress. If the conflict banner is still showing, choose again.`,
      documentId: safeId,
      dedupKey: `reload-skipped:${safeId}`,
      timestamp: Date.now(),
    });
  };
  // ADR-057, PR 3: Reload keeps the unsaved edits it discards, as the Version
  // history restore does (`actor: "user"`: no kept-edits banner, the user chose
  // this). A reload already in flight would skip this one, so report the skip
  // before keeping anything.
  if (isReloadInProgress(safeId)) {
    reportSkipped();
    return {};
  }
  const keepEdits = opts?.discardUnsavedEdits !== true;
  // A clean document with a pending conflict (a reload that lost a race to a
  // newer external write) "keeps" the text it already reloaded: harmless
  // clutter in Version history, accepted rather than a second disk read.
  const editsBefore = keepEdits ? unsavedEditsOf(safeId, doc, existing) : null;
  // Refuses with BACKUP_FAILED before anything changes.
  const keptBefore =
    editsBefore !== null
      ? await keepUnsavedEdits(existing.filePath, editsBefore, undefined, undefined, "user")
      : undefined;
  if (keptBefore) {
    if (getOpenDocs().get(safeId) !== existing) {
      throw reportKeptBackupOnFailure(
        Object.assign(new Error("Document was closed while it was being reloaded."), {
          code: "NO_DOCUMENT",
        }),
        safeId,
        existing.filePath,
        "reload",
        keptBefore,
        { actor: "user" },
      );
    }
    // The keep awaited: a newer conflict may have replaced the one clicked on.
    // Reload only for the episode the user saw; the kept copy stays listed.
    if (!sameEpisode()) return undefined;
  }
  const swap = keepEdits ? captureAtSwap(safeId, existing) : undefined;

  let reloaded: boolean;
  try {
    reloaded = await reloadFromDisk(
      safeId,
      resolvedFilePath,
      existing.format,
      swap ? { atSwap: swap.capture } : undefined,
    );
  } catch (err) {
    // Nothing swapped yet (e.g. the read failed): the edits are still in the
    // document, so report nothing about them.
    if (!swap?.fired) throw err;
    const kept = await keptAfterSwap(existing.filePath, swap, editsBefore, keptBefore, {
      actor: "user",
    });
    throw reportKeptBackupOnFailure(err, safeId, existing.filePath, "reload", kept, {
      actor: "user",
    });
  }
  if (!reloaded) {
    // Nothing was discarded: report no kept edits (the copy taken first stays
    // listed, harmlessly).
    reportSkipped();
    return {};
  }
  const unsavedEditsKept = await keptAfterSwap(existing.filePath, swap, editsBefore, keptBefore, {
    actor: "user",
  });
  pushNotification({
    id: generateNotificationId(),
    type: "file-reloaded",
    severity: "info",
    message: unsavedEditsKept
      ? `Reloaded from disk: ${path.basename(existing.filePath)}. Your unsaved edits were kept as a backup in Version history.`
      : `Reloaded from disk: ${path.basename(existing.filePath)}`,
    documentId: safeId,
    dedupKey: `reload:${safeId}`,
    timestamp: Date.now(),
  });
  return unsavedEditsKept ? { unsavedEditsKept } : {};
}
