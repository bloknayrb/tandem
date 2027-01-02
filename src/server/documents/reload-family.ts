/**
 * The reload family: replacing the content of an ALREADY-open document.
 *
 * Everything that OPENS a document moved to `documents/open.ts` in ADR-034
 * Unit 7a. What is left here are the four entries that take a document which
 * is already in the registry and swap its content out from under itself:
 *
 *   - `reloadDocumentFromMarkdown` — from a user-supplied markdown string
 *     (raw-source view/edit), via `routes/document-reload.ts`.
 *   - `restoreDocumentFromBackup` — from a pre-overwrite snapshot, via
 *     `routes/backups.ts` and `mcp/restore-backup.ts`.
 *   - `resolveExternalConflict` — keep-or-reload after an external write, via
 *     `routes/external-conflict.ts`.
 *   - `restoreWelcomeDocument` — the original welcome text, via
 *     `routes/replay-tutorial.ts` (Settings > Replay tutorial, #2605).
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
 * The write-and-reload core the backup restore and Replay tutorial share lives in
 * `replace-content.ts`, which only this module imports.
 *
 * `tests/server/documents-open.test.ts` names the five modules that may import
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
import type { MarkdownSource } from "../../shared/markdown-source.js";
import { withInternal } from "../../shared/origins.js";
import { generateNotificationId } from "../../shared/utils.js";
import {
  docBackupSnapshotPath,
  snapshotBeforeFirstWrite,
  snapshotKind,
} from "../file-io/doc-backup.js";
import { type Prepared, readsBytes } from "../file-io/index.js";
import { restoreBom } from "../file-io/line-endings.js";
import { canSaveToDisk, saveDocumentToDiskRetryingLock } from "../mcp/document-service.js";
import { isWelcomeDocPath, resetTutorialAnnotations } from "../mcp/tutorial-annotations.js";
import { pushNotification } from "../notifications.js";
import { resolveAppDataDir } from "../platform.js";
import { saveSession } from "../session/manager.js";
import { getDocument, getOrCreateDocument } from "../yjs/provider.js";
import { persistEnvelopeNow, wireAnnotationStore } from "./annotation-wiring.js";
import { ensureAutoSave } from "./autosave.js";
import { flagExternalConflict, readPendingConflict } from "./conflict.js";
import { isDirty } from "./dirty.js";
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
import { assertSourceUnchanged, readMarkdownSource } from "./markdown-source.js";
import { clearAndReload } from "./populate.js";
import { broadcastOpenDocs, getOpenDocs } from "./registry.js";
import { remapEnvelopeWins } from "./reload-remap.js";
import { assertReplaceable, replaceContentAndReload } from "./replace-content.js";
import { assertDiskVersionFits, readSnapshotWithinSizeLimit } from "./sync-state-cap.js";
import {
  acquireReloadGuard,
  flagIfChangedSince,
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
 * `revision` is the text the edits started from (`readMarkdownSource`). It is
 * checked before the parse, so a stale commit costs nothing, and again right
 * before the swap, with no await between: an edit Claude makes while a long text
 * is parsed is not replaced either. What it cannot see is another window's
 * typing still on its way here, as with every reload.
 *
 * Answers the document's text as it is after the swap, which is the submitted
 * text as Tandem writes it.
 *
 * Throws coded errors the routes map to HTTP status:
 *  - NO_DOCUMENT        — not currently open
 *  - DOCUMENT_CHANGED   — the document no longer reads as `revision`; nothing changed
 *  - UNSUPPORTED_FORMAT — only .md documents have an editable markdown source
 *  - READ_ONLY          — a read-only .md (e.g. CHANGELOG) must not be replaced
 *  - RELOAD_IN_PROGRESS — a concurrent reload (file-watcher or source edit) holds the guard
 */
export async function reloadDocumentFromMarkdown(
  id: string,
  markdown: string,
  revision?: string,
): Promise<MarkdownSource> {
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

  // Refuse while an external conflict is unresolved (#1238). `clearAndReload` below deletes the
  // flag and re-baselines SAVED_AT_VERSION, so committing would resolve the conflict silently — in
  // the "keep" direction — and the save that follows would overwrite the external change with no
  // notice at all. The source-view textarea is also stale by then: its content came from a
  // `documentId`-keyed fetch that never re-runs when the server replaces the Y.Doc, so a user who
  // had already chosen "Reload from file" would have that choice reversed by their own commit.
  // SourceView renders this inline and keeps the draft, so exiting source view to answer the banner
  // is a working exit.
  const doc = getDocument(id) ?? getOrCreateDocument(id);
  if (readPendingConflict(doc)) {
    throw Object.assign(
      new Error(
        "This file changed on disk while you had unsaved edits. Leave source view and choose Keep or Reload before applying markdown changes.",
      ),
      { code: "EXTERNAL_CONFLICT" },
    );
  }
  // Captured RAW (not narrowed), immediately after the check above with no await between — so this
  // is the map's exact value at the moment we confirmed no conflict was pending (undefined, given
  // the throw above). Passed through to clearAndReload as a guard (#1238 review finding):
  // `prepareContent` inside clearAndReload does real async work (markdown parse), and a genuine
  // external write can land during that gap and flag a NEW conflict via the file watcher.
  // clearAndReload's delete of Y_MAP_EXTERNAL_CONFLICT must only fire if the map still holds this
  // exact value by the time the transact runs — otherwise it would silently wipe a conflict this
  // reload never saw. Same identity-comparison pattern as reloadFromDisk's rawConflictBeforeReload
  // guard.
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
    const stillAsRead = () => {
      if (revision !== undefined) assertSourceUnchanged(doc, revision);
    };
    stillAsRead();
    // markCleanAfter:false keeps the doc dirty — the repopulation bumps the dirty version past
    // savedVersion, so any concurrent autosave's markCleanIfUnchanged(snapshot) sees a newer
    // version and won't clear-to-clean against stale content (#851 mechanism).
    const { filePath } = existing;
    const parseStartedAt = Date.now();
    const remap = await clearAndReload(id, doc, filePath, "md", existing, committed, {
      markCleanAfter: false,
      conflictGuard: { raw: rawConflictBeforeCommit },
      beforeSwap: stillAsRead,
      keepFileFacts: true,
    });
    const source = readMarkdownSource(doc);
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
      // Persist the new content to disk now. The only transient skip reachable here is the per-doc
      // autosave lock (`savingDocs`) being held by a concurrent 60s autosave at this instant —
      // every other skip reason is excluded (source is "file", not read-only, .md is save-eligible,
      // the doc is open, and the guard at the top of this function plus clearAndReload's flag
      // delete rule out the #1238 conflict gate), bar a file changed on disk, handled below. So
      // retry briefly to close the window where this route would report
      // success while disk still holds the pre-edit bytes (#1021 review SHOULD-FIX). If still
      // skipped after the retries, the doc is left dirty (markCleanAfter:false) and the next
      // autosave persists it — which is sound precisely BECAUSE no conflict can be pending here;
      // with one pending, #1238 blocks autosave and that fallback would not fire.
      //
      // One standing skip is reachable since #2273: a file read-only on disk.
      // The save has already raised the prompt that decides it, so the retry
      // helper returns it at once and the edits stay dirty in memory.
      // Another program's write during the parse is flagged, not overwritten (#2610 review).
      const raced = flagIfChangedSince(id, doc, filePath, parseStartedAt);
      const saved = raced ? null : await saveDocumentToDiskRetryingLock(id, "manual");
      if (saved?.status === "error") {
        // The disk write failed (saveDocumentToDisk already pushed a save-error
        // notification). The Y.Doc reload succeeded and the doc is left dirty,
        // so autosave will keep retrying — don't fail the in-memory reload.
        console.error(
          "[Tandem] reloadDocumentFromMarkdown: disk save failed for %s: %s",
          id,
          saved.reason,
        );
      } else if (saved?.status === "skipped" && saved.skipCode === "FILE_MODIFIED") {
        // Another program wrote the file and the watcher has not said so (still in its debounce,
        // or not working on this disk). The save saw it, because the commit kept the file's
        // baseline (`keepFileFacts`); ask, as for one the watcher did deliver.
        flagExternalConflict(id, doc, filePath, {
          kind: "external-edit",
          diskChanged: true,
          detectedAt: Date.now(),
        });
      }
    }
    broadcastOpenDocs();
    ensureAutoSave();
    return source;
  } finally {
    releaseReloadGuard(id);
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
  /** What the user still has to do, a sentence already in `message`; the editor's own toast adds it. */
  note?: string;
  /** The id of the notice that says so. The editor's own toast takes it, or one restore counts twice. */
  noticeId?: string;
}

/**
 * What a `.pmd` restore leaves to the user: it swaps the text and writes
 * nothing, and answers it kept go back at the save (`pmd-restore.ts`). Fixed
 * text, never the document's. Undefined for a format whose restore writes the file.
 */
function restoreNoteFor(format: string, formAnswers = false): string | undefined {
  if (format !== "pmd") return undefined;
  return formAnswers
    ? "Press Save to put the text, and any form answers the file has lost, into the file."
    : "Only the text is back. Press Save to put it into the file.";
}

/**
 * Restore an open document from a pre-overwrite snapshot under
 * `{APP_DATA}/doc-backups/`, selected by exact-basename match on `backupName`
 * (#1086 — written by `snapshotBeforeFirstWrite`, see `file-io/doc-backup.ts`).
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
  const existing = assertReplaceable(id);

  const appDataDir = resolveAppDataDir();
  const snapshotPath = docBackupSnapshotPath(existing.filePath, appDataDir, backupName);
  if (!snapshotPath) {
    throw Object.assign(new Error(`"${backupName}" is not a valid backup snapshot name.`), {
      code: "FILE_NOT_FOUND",
    });
  }
  let content: string | Buffer;
  try {
    // #1982: refuses a backup over MAX_FILE_SIZE before reading it.
    content = await readSnapshotWithinSizeLimit(
      snapshotPath,
      existing.filePath,
      readsBytes(existing.format),
    );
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

  const { unsavedEditsKept, formAnswers } = await replaceContentAndReload(id, existing, content, {
    keepUnsavedEdits: opts?.keepUnsavedEdits === true,
    actor,
    // The snapshot being restored is protected from both kinds' prunes: it is
    // the version this restore writes back, and pruning it would leave that
    // version on disk alone, for the next overwrite to destroy.
    protect: backupName,
    // Kept edits a banner may be pointing at are in the file now, whoever restored them.
    ...(snapshotKind(backupName) === "unsaved" ? { acknowledge: backupName } : {}),
  });

  const note = restoreNoteFor(existing.format, formAnswers);
  const pmdRestoreNote = note ? ` ${note}` : "";
  let noticeId: string | undefined;
  if (unsavedEditsKept && actor === "claude") {
    // The kept-edits notice replaces the plain one: it says the same thing and
    // where the discarded edits went.
    notifyUnsavedEditsKept(
      id,
      existing.filePath,
      "restore",
      unsavedEditsKept,
      "done",
      pmdRestoreNote,
    );
  } else {
    noticeId = generateNotificationId();
    pushNotification({
      id: noticeId,
      type: "file-reloaded",
      severity: "info",
      message:
        (unsavedEditsKept
          ? `Restored ${path.basename(existing.filePath)} from backup. Your unsaved edits were kept as a backup.`
          : `Restored ${path.basename(existing.filePath)} from backup.`) + pmdRestoreNote,
      documentId: id,
      // The editor's own "Restored." shares this key, and both carry the note:
      // the newer of two notices on one key replaces the other.
      dedupKey: `restore-backup:${id}`,
      timestamp: Date.now(),
    });
  }

  return {
    message: `Restored ${path.basename(existing.filePath)} from backup ${backupName}.${pmdRestoreNote}`,
    restoredFrom: snapshotPath,
    filePath: existing.filePath,
    ...(unsavedEditsKept ? { unsavedEditsKept } : {}),
    ...(note ? { note } : {}),
    ...(noticeId ? { noticeId } : {}),
  };
}

/**
 * Settings > Replay tutorial (#2605): put the ORIGINAL welcome text back into the open
 * `welcome.md` (`id`) and reset the tutorial seeds. The route (`routes/replay-tutorial.ts`) owns
 * which file and which text; this owns the write, the reload and the reset.
 *
 * The write goes through the same core as a backup restore, with two differences, both because
 * the bytes written here are not themselves a backup:
 *  - the user's saved copy MUST land in Version history first: a snapshot that fails or hits the
 *    size cap refuses with `BACKUP_FAILED` and writes nothing (`requireDiskSnapshot`);
 *  - when the disk already holds `pristine` byte for byte, there is no copy of the
 *    user's to keep, and a write the OS refuses (a read-only npm package dir) is accepted
 *    (`sameTextOnDiskOk`, decided after the edits are kept).
 * Unsaved edits are always kept first (ADR-057), as actor `user`: the user asked for this, so no
 * Claude notice and no kept-edits banner.
 *
 * Then every seed is reset to pending (`resetTutorialAnnotations`). That write is `withInternal`,
 * which the durable store skips, so the envelope is persisted now, and so is the session file:
 * when nothing was written the source file's mtime is unchanged, and a session saved before the
 * reset would otherwise restore the resolved seeds after a crash.
 *
 * Same coded errors as `restoreDocumentFromBackup` (`CONFLICT`: the file changed or was deleted
 * during the replay), plus `BACKUP_FAILED`, and `NO_DOCUMENT` when the tab closed after the write.
 */
export async function restoreWelcomeDocument(
  id: string,
  pristine: string,
): Promise<{ resetSeedIds: string[]; unsavedEditsKept?: KeptBackup }> {
  const existing = assertReplaceable(id);
  // Tutorial seeds go only on sample/welcome.md (src/server/CLAUDE.md); never write pristine text
  // or seeds into another document, whoever calls this.
  if (!isWelcomeDocPath(existing.filePath)) {
    throw Object.assign(new Error("Only the welcome document can be restored this way."), {
      code: "INVALID_PATH",
    });
  }
  const { diskKept, unsavedEditsKept } = await replaceContentAndReload(id, existing, pristine, {
    keepUnsavedEdits: true,
    actor: "user",
    requireDiskSnapshot: true,
    sameTextOnDiskOk: true,
  });
  // The awaits since the write leave room for `POST /api/close` (not queued). A closed tab's Y.Doc
  // must not be recreated empty and saved as its session; the restored text is on disk.
  const doc = getOpenDocs().has(id) ? getDocument(id) : undefined;
  if (doc === undefined) {
    throw Object.assign(
      new Error("welcome.md was closed during the replay. Its original text is restored on disk."),
      { code: "NO_DOCUMENT" },
    );
  }
  const resetSeedIds = resetTutorialAnnotations(doc, existing.filePath);
  await Promise.all([
    persistEnvelopeNow(id, doc, existing.filePath),
    saveSession(existing.filePath, existing.format, doc, {
      dirty: isDirty(id),
      conflict: readPendingConflict(doc),
    }).catch((err: unknown) =>
      console.error("[Tandem] Replay tutorial: session save failed for %s:", id, err),
    ),
  ]);
  const keptSomewhere = diskKept || unsavedEditsKept !== undefined;
  pushNotification({
    id: generateNotificationId(),
    type: "file-reloaded",
    severity: "info",
    message: keptSomewhere
      ? "Restored the original welcome text. Your copy is in Version history."
      : "Restored the original welcome text.",
    documentId: id,
    dedupKey: `replay-tutorial:${id}`,
    timestamp: Date.now(),
  });
  return unsavedEditsKept ? { resetSeedIds, unsavedEditsKept } : { resetSeedIds };
}

/** What a resolve did beyond clearing the conflict (ADR-057, PR 3). */
export interface ResolveConflictResult {
  /** Reload: the unsaved edits it discarded, kept as a backup first. */
  unsavedEditsKept?: KeptBackup;
  /** Keep: whether the version on disk is held by a backup the next save cannot overwrite. */
  diskVersionKept?: boolean;
}

/** Back up the version on disk; undefined when there is no file, so nothing for a save to overwrite. */
async function keepDiskVersionOf(
  documentId: string,
  filePath: string,
): Promise<boolean | undefined> {
  const snap = await snapshotBeforeFirstWrite(filePath, {
    appDataDir: resolveAppDataDir(),
    documentId,
    ignoreRunGate: true,
  });
  if (snap === "skipped-no-source") return undefined;
  return snap === "written" || snap === "skipped-identical";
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
  // path.basename eliminates directory components so CodeQL does not trace user input (the request
  // body's documentId, per handleResolveExternalConflict's own comment) through Map.get(id) to
  // existing.filePath FS sinks (js/path-injection) — same technique as closeDocumentById. The
  // actual FS path used below (`existing.filePath`) always comes from the server-owned OpenDoc
  // registry, never from request input, regardless of `id`'s shape.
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

  // reloadFromDisk returns false (and leaves the flag untouched) when a concurrent reload already
  // holds `reloadInProgress` — in that case this click didn't perform a reload, so don't claim it
  // did. A user pressed a button, though, so a skip is REPORTED rather than swallowed (#1663): HTTP
  // 200 with no toast reads as "nothing happened". The report lives here, not in `reloadFromDisk`'s
  // guard-fail branch, because the file-watcher caller's silence on the same `false` is correct
  // (the in-flight holder reports its own reload) and the backup-restore caller already throws
  // RELOAD_IN_PROGRESS.
  const reportSkipped = (label = "Reload from file"): void => {
    // `pushNotification` reaches every tab, including the one whose reload
    // won, so the wording must read correctly there too. Its own `dedupKey`
    // keeps it from coalescing with `reload:` or `external-conflict:`.
    pushNotification({
      id: generateNotificationId(),
      type: "external-conflict",
      severity: "warning",
      message: `${label} did not run for ${path.basename(existing.filePath)}: a reload of it was already in progress. If the conflict banner is still showing, choose again.`,
      documentId: safeId,
      dedupKey: `reload-skipped:${safeId}`,
      timestamp: Date.now(),
    });
  };
  if (choice === "keep") {
    // Only re-baseline for a format that HAS a save path. The baseline exists to unblock the
    // external-modification guard on the next save; `.html` has no next save (`saveDocumentToDisk`
    // refuses it outright), so the write would buy nothing and cost something: TabItem reads any
    // SAVED_AT_VERSION change as "saved", clearing the unsaved dot and flashing a check on a
    // document whose edits still exist only in memory (#1238).
    const canSave = canSaveToDisk(existing.format);
    // A read-only document has no next save to overwrite the disk version.
    // Only a real file Tandem may save over has a disk version at risk: not a
    // read-only document (no next save), not an upload or scratchpad (no file).
    const keepDiskVersion = canSave && existing.readOnly !== true && existing.source === "file";
    // Safe FS sink (CodeQL js/path-injection): `resolvedFilePath` is derived
    // from `existing.filePath`, the OpenDoc registry's server-managed path
    // (only ever set by openFromDisk / resolveAndValidatePath / a validated
    // rename or save-as / an upload) — never raw request input.
    // `openFromUpload` is the fourth setter and the one this enumeration used to omit: it registers
    // a synthetic `upload://<uuid>/<name>` whose only caller-controlled segment is reduced by
    // `crossBasename` before it is joined, and `isUploadPath` diverts that path from every fs sink
    // anyway. Same established false-positive class as document-service.ts's FS sinks; dismiss per
    // issue #1042. Stat BEFORE the snapshot (as `reloadFromDisk` does): the baseline must never be
    // newer than the bytes the backup holds, or a write landing between the two would pass the next
    // save's mtime guard uncopied.
    const stat = canSave ? await fs.stat(resolvedFilePath).catch(() => null) : null;
    // When that stat failed (a transient read-lock), the baseline falls back
    // to this time, taken before the snapshot reads the file, never a later
    // stat: one after the read could carry a write the backup does not hold.
    const beforeSnapshot = Date.now();
    // ADR-057, PR 3: the next save overwrites the version on disk, so keep it first, every time
    // (the run's once-per-path gate is usually spent by an earlier save). Warn and proceed on
    // failure — the in-memory edits are the newer data, the disk kind's contract — but say so: the
    // module's own warnings are latched once per run or per path.
    const diskVersionKept = keepDiskVersion
      ? await keepDiskVersionOf(safeId, existing.filePath)
      : undefined;
    // A Reload chosen first and still running (a slow folder: the browser stops
    // waiting for it) replaces the text whatever this does. Clearing the
    // question would say the edits were kept.
    if (isReloadInProgress(safeId)) {
      reportSkipped("Keep my edits");
      return {};
    }
    const liveDoc = getDocument(safeId) ?? doc;
    let resolved = false;
    withInternal(liveDoc, () => {
      // Guarded, not unconditional (review finding): the awaits above were async, so the file
      // watcher could have flagged a NEWER conflict while they were in flight. "Keep" only means
      // "keep the edits I saw when I clicked" — it must not also silently dismiss a conflict that
      // arrived after the click.
      if (sameEpisode()) {
        const meta = liveMeta();
        meta.delete(Y_MAP_EXTERNAL_CONFLICT);
        // Fallback when the file is transiently unreadable (e.g. another program's lock): clearing the
        // flag without re-baselining would hide the banner while the external-modification guard
        // kept blocking every subsequent save until the document was closed and reopened.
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
  // The disk version is checked against the limits BEFORE the keep, so a refusal leaves no
  // backup behind (#2621 review); the reload reuses that parse while the file is unchanged.
  let checked: { source: string | Buffer; prepared: Prepared } | undefined;
  const keptBefore =
    editsBefore !== null
      ? await assertDiskVersionFits(doc, resolvedFilePath, existing.format).then((c) => {
          checked = c;
          return keepUnsavedEdits(existing.filePath, editsBefore, undefined, undefined, "user");
        })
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
    reloaded = await reloadFromDisk(safeId, resolvedFilePath, existing.format, {
      checked,
      ...(swap ? { atSwap: swap.capture } : {}),
    });
  } catch (err) {
    // Nothing swapped yet (e.g. the read failed): the edits are still in the document; name only
    // a backup already kept.
    if (!swap?.fired) {
      throw reportKeptBackupOnFailure(err, safeId, existing.filePath, "reload", keptBefore, {
        actor: "user",
      });
    }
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
