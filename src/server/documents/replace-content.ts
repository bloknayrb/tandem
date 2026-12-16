/**
 * The shared write-and-reload core behind `reload-family.ts`'s backup restore and Replay
 * tutorial (#2605): check that an open document may be replaced, then write new bytes over its
 * file and reload the document from them. It was moved out of `reload-family.ts` to keep that file
 * under the size ratchet; `reload-family.ts` is its only importer, and its callers' contracts
 * (coded errors, notifications) are documented there.
 */

import path from "path";
import { Y_MAP_DOCUMENT_META, Y_MAP_SAVED_AT_VERSION } from "../../shared/constants.js";
import { withInternal } from "../../shared/origins.js";
import {
  acknowledgeKeptEdits,
  markSnapshotNewest,
  snapshotBeforeFirstWrite,
} from "../file-io/doc-backup.js";
import { atomicWrite, atomicWriteBuffer } from "../file-io/index.js";
import { rearmWatch, recordSelfWrite, suppressNextChange } from "../file-watcher.js";
import { resolveAppDataDir } from "../platform.js";
import { getOrCreateDocument } from "../yjs/provider.js";
import {
  captureAtSwap,
  type KeepActor,
  type KeptBackup,
  keepUnsavedEdits,
  keptAfterSwap,
  reportKeptBackupOnFailure,
  unsavedEditsOf,
} from "./keep-unsaved.js";
import { getOpenDocs, type OpenDoc } from "./registry.js";
import { assertReloadFits, assertRestoreFits } from "./sync-state-cap.js";
import { isReloadInProgress, reloadFromDisk } from "./watcher.js";

/** Formats restorable from pre-overwrite doc-backups. .docx joined .md/.txt once
 *  the binary save path also snapshots before overwriting; the snapshot module
 *  is format-agnostic (raw bytes), so a .docx snapshot restores byte-identical. */
const RESTORE_FORMATS = new Set(["md", "txt", "docx"]);

/**
 * The checks every caller-initiated replace runs before reading anything: open, file-backed,
 * restorable format, writable, and no reload in flight.
 */
export function assertReplaceable(id: string): OpenDoc {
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
  return existing;
}

export interface ReplaceOptions {
  /** Keep the document's unsaved edits as a backup first (ADR-057); a failure refuses. */
  keepUnsavedEdits: boolean;
  actor: KeepActor;
  /** A backup name neither kind's prune may remove (the one being written back). */
  protect?: string;
  /** A kept-edits backup to mark seen once its bytes are in the file. */
  acknowledge?: string;
  /**
   * Refuse with `BACKUP_FAILED`, writing nothing, unless the current disk bytes are in a backup
   * (written, or already byte-identical to the newest one). For content that is not itself a
   * backup, where a failed snapshot would lose the user's saved copy for good (#2605).
   */
  requireDiskSnapshot?: boolean;
  /** The disk already holds `content`: reload from it, writing and snapshotting nothing. */
  skipWrite?: boolean;
}

/**
 * Write `content` over an open document's file and reload the document from it: the shared core
 * of `restoreDocumentFromBackup` and `restoreWelcomeDocument`. Annotations survive and re-anchor
 * through `reloadFromDisk`; the write is the suppress/write/record triple so the watcher does not
 * read it as an external edit.
 */
export async function replaceContentAndReload(
  id: string,
  existing: OpenDoc,
  content: string | Buffer,
  opts: ReplaceOptions,
): Promise<{ unsavedEditsKept?: KeptBackup }> {
  const { actor, protect } = opts;
  const appDataDir = resolveAppDataDir();
  const isDocx = existing.format === "docx";
  const keepEdits = opts.keepUnsavedEdits;
  // ADR-057: keep the unsaved edits this restore would discard FIRST, so every refusal
  // (`BACKUP_FAILED`: the serializer, a failed write, the size cap) comes before anything is
  // written or pruned — the disk snapshot below included. Edits typed during the awaits below are
  // read again at the reload's swap.
  const restoreDoc = getOrCreateDocument(id);
  // #1310 / #1982: refuse a backup that cannot be loaded BEFORE anything is
  // kept or written (#2621 review), so a refusal leaves no backup behind.
  const checked = await assertRestoreFits(restoreDoc, existing, content);
  const editsBefore = keepEdits ? unsavedEditsOf(id, restoreDoc, existing) : null;
  const incoming = typeof content === "string" ? content : undefined;
  const keptBefore =
    editsBefore !== null
      ? await keepUnsavedEdits(existing.filePath, editsBefore, incoming, protect, actor)
      : undefined;

  if (!opts.skipWrite) {
    // Preserve the CURRENT on-disk bytes before overwriting them, so a restore is itself
    // reversible. Every restore, not only the run's first overwrite (ADR-057): after a Claude
    // force-open the bytes on disk can be an external version an earlier autosave's once-per-run
    // snapshot never saw, and a restore picked by name from the Version history is undone from
    // that list. A backup restore proceeds whatever the outcome (the bytes it writes are a
    // backup); `requireDiskSnapshot` refuses instead.
    const outcome = await snapshotBeforeFirstWrite(existing.filePath, {
      appDataDir,
      documentId: id,
      ignoreRunGate: true,
      ...(protect !== undefined ? { protect } : {}),
    });
    if (opts.requireDiskSnapshot && (outcome === "failed" || outcome === "skipped-size-cap")) {
      throw reportKeptBackupOnFailure(
        Object.assign(
          new Error(
            `Couldn't keep a backup of ${path.basename(existing.filePath)}, so it was left unchanged.`,
          ),
          { code: "BACKUP_FAILED" },
        ),
        id,
        existing.filePath,
        "restore",
        keptBefore,
        { actor },
      );
    }
  }
  // The edits were kept before that disk snapshot; make them the newest backup again, so they list
  // first. The reported time is the one the listing will show.
  if (keptBefore) {
    const markedAt = await markSnapshotNewest(existing.filePath, appDataDir, keptBefore.name);
    if (markedAt !== undefined) keptBefore.timestamp = markedAt;
  }
  const swap = keepEdits ? captureAtSwap(id, existing) : undefined;
  // Whether anything the edits lived in has changed yet: the file once the write lands, the
  // document once the swap runs. A failure before either discards nothing, so it reports no backup.
  // The awaits above (the backups) are long enough for the tab to be closed —
  // `POST /api/close` is not queued. Writing now would overwrite the file of a document no longer
  // open and recreate its Y.Doc in `reloadFromDisk`; refuse instead, naming any backup already kept
  // (the close may have dropped the edits it holds).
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
  // #1310: validate again just BEFORE the write, never in the reload below: that runs after the
  // bytes are committed, so a refusal there leaves them on disk under the pre-restore Y.Doc with a
  // stale `savedAtVersion`, and the autosave external-modification guard misfires. The backups'
  // awaits may have grown the document. Synchronous, on the first check's parse (#2610 review).
  const fileName = path.basename(existing.filePath);
  refitOrReport(
    () => assertReloadFits(getOrCreateDocument(id), checked, fileName),
    (e) => reportKeptBackupOnFailure(e, id, existing.filePath, "restore", keptBefore, { actor }),
  );
  let fileWritten = false;
  try {
    if (!opts.skipWrite) {
      // Inner try/finally wrapping exactly the suppress/write/record triple (#1749). On POSIX this
      // write is a tmp+rename that replaces the inode, so without the re-arm the restore would
      // kill this document's own watcher; and without the `finally` a throw from the write would
      // leave the arrival counter armed for 2 s on a live watcher, swallowing the next external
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
        // Content backstop for the watcher: the restore write's own `change`-event echo can leak
        // past the single suppressNextChange (NTFS fires ~2 events). The direct reloadFromDisk
        // below does the intended re-anchor; this stops the leaked echo from triggering a SECOND,
        // spurious reload + "file changed" toast. It MUST stay ahead of `rearmWatch`: the re-arm
        // clears the suppression counter, so this fingerprint is the only layer left.
        recordSelfWrite(existing.filePath, content);
      } finally {
        rearmWatch(existing.filePath);
      }
    }
    // Kept edits a banner may be pointing at are in the file now, whoever restored them, and stay
    // there if the reload below fails. Before any notice goes out, so a client re-reading on it
    // finds them seen. (The Version history's own keeps were never unseen.) Best-effort: the
    // restore does not depend on it.
    if (opts.acknowledge !== undefined) {
      const name = opts.acknowledge;
      await acknowledgeKeptEdits(existing.filePath, appDataDir, [name]).catch((ackErr: unknown) =>
        console.error("[Restore] could not mark %s as seen:", name, ackErr),
      );
    }
    // The early reloadInProgress check above closes the common case, but a watcher reload can still
    // start during the awaits since that check. A silent skip here would report success while the
    // Y.Doc still holds pre-restore content — surface it as the same coded error instead.
    // `checked`: the check above stands for this reload, which must not refuse now that the file is
    // written (#2621 review), so it swaps in what that check parsed rather than parsing again
    // (#2610 review). With `skipWrite` the disk already holds `content`, so the same holds.
    // A Y.Doc swapped in by a connecting tab is the same "not reloaded" (#2610 review).
    const reloaded = await reloadFromDisk(id, existing.filePath, existing.format, {
      atSwap: swap?.capture,
      checked: { source: content, prepared: checked, written: true },
    }).catch(falseIfReplaced);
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

  // The restored bytes are the new saved baseline. Without this, the autosave external-modification
  // guard (file mtime > savedAtVersion) would treat the restore write as a foreign edit and skip
  // every subsequent autosave. Same withInternal-tagged metadata write as initSavedBaseline.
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
  return unsavedEditsKept ? { unsavedEditsKept } : {};
}

/** Run a synchronous fit check; a refusal is rethrown as `report` words it. */
function refitOrReport(check: () => void, report: (err: unknown) => unknown): void {
  try {
    check();
  } catch (err) {
    throw report(err);
  }
}

function falseIfReplaced(err: unknown): false {
  if ((err as { code?: unknown } | null)?.code === "RELOAD_IN_PROGRESS") return false;
  throw err;
}
