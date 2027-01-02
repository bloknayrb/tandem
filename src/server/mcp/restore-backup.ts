/**
 * `tandem_restoreBackup`: list an open document's backups, or restore one.
 */

import path from "path";
import { z } from "zod";
import { restoreDocumentFromBackup } from "../documents/reload-family.js";
import { listDocBackups } from "../file-io/doc-backup.js";
import { resolveAppDataDir } from "../platform.js";
import { backupKeptFields } from "./backup-kept.js";
import { getCurrentDoc } from "./document-service.js";
import { noClaim, ownedWrite, writeTarget } from "./owned-op.js";
import { fileActionRefusal } from "./read-only-error.js";
import {
  type McpToolResult,
  mcpError,
  mcpSuccess,
  noDocumentError,
  withErrorBoundary,
} from "./response.js";
import type { ToolHost } from "./tool-host.js";

const RESTORE_PASS_THROUGH = [
  "RELOAD_IN_PROGRESS",
  "BACKUP_FAILED",
  "FILE_TOO_LARGE",
  "PARSE_BUSY",
  "CONFLICT",
] as const;

export function registerRestoreBackupTool(server: ToolHost): void {
  server.tool(
    "tandem_restoreBackup",
    "Restore a document from a backup. Tandem snapshots a document's on-disk bytes before its " +
      "first overwrite each server run and before every restore (.md/.txt), " +
      "and keeps .md/.txt unsaved edits that tandem_open force, a restore or tandem_close discarded. " +
      "Call without `backup` to list available " +
      "snapshots (newest first), then, once the user has picked one, call again with `backup` set " +
      "to its name to restore it. " +
      "Restoring overwrites the file on disk with the snapshot and reloads the open document in " +
      "place; annotations are preserved and re-anchored. The bytes it overwrites are snapshotted " +
      "first, and unsaved in-memory edits it discards are kept as a backup named in the result as " +
      "backupKept (each entry's kind says which: disk or unsaved); if that backup cannot be kept, " +
      "nothing is restored and the call answers BACKUP_FAILED. Refused for read-only, uploaded and " +
      "scratchpad documents. A .pmd restore replaces the text, with form answers the file lacks, and never writes the file.",
    {
      documentId: z.string().optional().describe("Target document ID (defaults to active doc)"),
      backup: z
        .string()
        .optional()
        .describe("Snapshot filename to restore. Omit to list available snapshots."),
    },
    withErrorBoundary("tandem_restoreBackup", async (args, caller) => {
      // List mode (no `backup`) is a read: no check, no claim, no queue.
      // Restore mode replaces the document's content, so it is a write. Both
      // act on the basename of the id, so that is the id that is checked.
      const givenId = args.documentId !== undefined ? path.basename(args.documentId) : undefined;
      if (args.backup === undefined) return restoreBackupBody(args.documentId);
      return ownedWrite(
        caller,
        "tandem_restoreBackup",
        { given: args.documentId, resolve: () => writeTarget(givenId) },
        restoreBackupBody,
      );

      async function restoreBackupBody(documentId: string | undefined): Promise<McpToolResult> {
        // path.basename on the ID strips any directory components so CodeQL
        // does not trace args.documentId through Map.get to existing.filePath.
        // Valid IDs (64-char hex / upload_*) have no separators, so this is a
        // no-op at runtime.
        const safeDocId = documentId !== undefined ? path.basename(documentId) : undefined;
        const docState = getCurrentDoc(safeDocId);
        if (!docState) return noClaim(noDocumentError());

        const { filePath } = docState;

        // One code path for every format (#1768). The no-`backup` call lists and
        // never writes.
        try {
          if (args.backup === undefined) {
            if (docState.source !== "file") {
              return mcpError(
                "INVALID_PATH",
                "Uploaded documents and scratchpads have no on-disk backups.",
              );
            }
            const backups = await listDocBackups(filePath, resolveAppDataDir());
            if (backups.length === 0) {
              return mcpError(
                "FILE_NOT_FOUND",
                `No backups found for ${path.basename(filePath)}. Tandem snapshots a ` +
                  "document's on-disk bytes before its first overwrite each server run and " +
                  "before every restore, and keeps unsaved edits a Claude reload, restore or " +
                  "close discarded.",
              );
            }
            return mcpSuccess({
              filePath,
              backups,
              message:
                "Snapshots listed newest first." +
                " Once the user has picked one, call tandem_restoreBackup again with `backup`" +
                " set to its name to restore it.",
            });
          }
          // ADR-057: unsaved edits the restore discards are kept as a backup
          // first; a backup that cannot be kept refuses with nothing written.
          // `message` already holds `note`, and `noticeId` is for the editor.
          const {
            unsavedEditsKept,
            note: _note,
            noticeId: _noticeId,
            ...result
          } = await restoreDocumentFromBackup(docState.id, path.basename(args.backup), {
            keepUnsavedEdits: true,
          });
          return mcpSuccess({
            ...result,
            ...(unsavedEditsKept ? backupKeptFields(unsavedEditsKept, "restore") : {}),
          });
        } catch (err) {
          const e = err as Error & { code?: string; keptBackupNote?: string };
          // A document closed mid-restore after its edits were kept (ADR-057):
          // the fixed message would drop the backup's name.
          if (e.code === "NO_DOCUMENT" && e.keptBackupNote) {
            return noClaim(mcpError("NO_DOCUMENT", e.message));
          }
          if (e.code === "NO_DOCUMENT") return noClaim(noDocumentError());
          if (e.code === "FILE_NOT_FOUND") return mcpError("FILE_NOT_FOUND", e.message);
          // An upload or scratchpad source has no on-disk location to restore
          // into (#1823: the same code list mode gives it). It is decided by the
          // document's source, fixed at open, so it leaves no claim (#2358).
          if (e.code === "INVALID_PATH") return noClaim(mcpError("INVALID_PATH", e.message));
          if (e.code === "UNSUPPORTED_FORMAT") return noClaim(mcpError("FORMAT_ERROR", e.message));
          if (e.code === "READ_ONLY")
            return noClaim(mcpError("READ_ONLY", fileActionRefusal(e.code, e.message)));
          // BACKUP_FAILED, FILE_TOO_LARGE (#1982), CONFLICT (#2605): refused before the write.
          const passThrough = RESTORE_PASS_THROUGH.find((code) => code === e.code);
          if (passThrough) return mcpError(passThrough, e.message);
          throw err;
        }
      }
    }),
  );
}
