/**
 * MCP tools for applying accepted suggestions back into .docx files as
 * tracked changes, and restoring from backup.
 */

import type { Stats } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { randomUUID } from "crypto";
import fs from "fs/promises";
import path from "path";
import { z } from "zod";
import {
  Y_MAP_DOCUMENT_META,
  Y_MAP_EXTERNAL_CONFLICT,
  Y_MAP_SAVED_AT_VERSION,
} from "../../shared/constants.js";
import { rejectUnsafeWindowsPrefix } from "../../shared/windows-path-safety.js";
import { restoreDocumentFromBackup } from "../documents/reload-family.js";
import {
  type DocBackupSnapshot,
  docxSidecarBackupPath,
  listDocBackups,
  snapshotBeforeFirstWrite,
} from "../file-io/doc-backup.js";
import { docxEnabled } from "../file-io/docx-flag.js";
import {
  type AcceptedSuggestion,
  applyTrackedChanges,
  atomicWriteBuffer,
} from "../file-io/index.js";
import { resolveAppDataDir } from "../platform.js";
import { relPosToFlatOffset } from "../positions.js";
import { narrowConflict } from "../session/manager.js";
import { backupKeptFields } from "./backup-kept.js";
import { extractText } from "./document-model.js";
import { getCurrentDoc, requireDocument } from "./document-service.js";
import { YDocStore } from "./document-store.js";
import { noClaim, ownedWrite, writeTarget } from "./owned-op.js";
import {
  lockOrPermissionCode,
  type McpToolResult,
  mcpError,
  mcpSuccess,
  noDocumentError,
  withErrorBoundary,
} from "./response.js";

// ---------------------------------------------------------------------------
// Shared core logic (used by both MCP tool and API endpoint)
// ---------------------------------------------------------------------------

export interface ApplyChangesResult {
  applied: number;
  rejected: number;
  rejectedDetails: Array<{ id: string; reason: string }>;
  commentsResolved: number;
  backupPath: string;
  pendingWarning?: string;
}

/**
 * Collect accepted suggestions, apply them as tracked changes to the original
 * .docx, write a backup, and atomically replace the file.
 */
/**
 * A sibling of `base` that is unlikely to exist, for when a backup is already there.
 *
 * Two things here are load-bearing and both were bugs.
 *
 * The `ext ? … : base` guard: `path.extname` returns `""` for an extensionless
 * path, and `slice(0, -0)` is `slice(0, 0)` — the empty string, because
 * `-0 === 0`. The old code therefore turned an absolute `backupPath` with no
 * extension into a bare `"-<timestamp>"`, a RELATIVE path resolved against the
 * server's cwd, discarding the `path.resolve` sanitizing done at the top of
 * `applyChangesCore`. The size check that follows stats the file that was
 * actually written, so the sizes matched and the apply reported success with
 * the user's backup silently somewhere else under a garbage name.
 *
 * The random suffix: a bare `Date.now()` is not a uniquifier. A `copyFile`
 * EEXIST returns immediately, so a retry lands in the same millisecond and
 * recomputes the identical name — five identical collisions rather than five
 * attempts. Same reasoning, and the same shape, as `integrations/backup.ts`'s
 * `backupFilename()`, `doc-backup.ts`'s snapshot names and `tempSiblingPath`.
 */
function uniqueBackupPath(base: string): string {
  const ext = path.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  return `${stem}-${Date.now()}-${randomUUID().slice(0, 8)}${ext}`;
}

/**
 * Copy `src` to `first`, create-only, uniquifying on collision.
 *
 * `COPYFILE_EXCL` is what closes the check-then-act between probing the
 * destination and writing it. The retry recomputes from `defaultBackup` rather
 * than from the name that just collided: compounding walks toward
 * `ENAMETOOLONG`, which is not an `EEXIST` and would escape raw.
 *
 * Returns where the backup actually landed.
 */
async function copyBackupExclusive(
  src: string,
  defaultBackup: string,
  first: string,
): Promise<string> {
  let dest = first;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await fs.copyFile(src, dest, fs.constants.COPYFILE_EXCL);
      return dest;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      dest = uniqueBackupPath(defaultBackup);
    }
  }
  throw Object.assign(new Error("Could not find a free backup filename after 5 attempts."), {
    code: "BACKUP_FAILED",
  });
}

/**
 * Is `target` (an absolute, canonical path) Tandem's app-data directory or
 * inside it? (#1123 item 31, review round 1.) The app-data directory holds the
 * local-model settings (`models.json`, `local-model-settings.json`,
 * `chat-answerer.json`, the announced record and its baseline marker), and
 * #2410's acceptance rests on no caller-named writer reaching them, so a
 * caller-supplied `backupPath` may not land anywhere in it.
 *
 * Both sides are canonical in the SAME flavour: `target`'s parent comes from
 * `fs.promises.realpath` (the native one, which expands Windows 8.3 short
 * names), and so does the root here; never mix it with the JS flavour
 * (CLAUDE.md, #2400). Windows and macOS compare case-insensitively, as their
 * default filesystems do. A root that does not exist holds nothing, and the
 * target's parent exists (it was just realpathed), so the plain resolved form
 * is then enough.
 */
async function isInsideAppDataDir(target: string): Promise<boolean> {
  const configured = resolveAppDataDir();
  let root: string;
  try {
    root = await fs.realpath(configured);
  } catch {
    root = path.resolve(configured);
  }
  const fold = (p: string) =>
    process.platform === "win32" || process.platform === "darwin" ? p.toLowerCase() : p;
  const rel = path.relative(fold(root), fold(target));
  if (rel === "") return true;
  if (path.isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${path.sep}`);
}

export async function applyChangesCore(
  documentId?: string,
  author?: string,
  backupPath?: string,
): Promise<ApplyChangesResult> {
  // Sanitize caller-supplied strings up front so CodeQL does not trace user input through
  // Map.get(id) to existing.filePath (js/path-injection). path.basename eliminates directory
  // components from the document ID (valid IDs are 64-char hex / upload_* — no separators, so this
  // is a no-op at runtime). path.resolve normalises backupPath to an absolute path, which is also
  // the CodeQL-recognised sanitizer already used for the UNC check.
  const safeDocId = documentId !== undefined ? path.basename(documentId) : undefined;
  const resolvedBackupPath = backupPath !== undefined ? path.resolve(backupPath) : undefined;

  // Reject UNC / device-namespace backup paths (Windows NTLM hash leak).
  //
  // RAW **and** resolved, in that order — checking only the resolved form makes this inert on
  // POSIX, which is the exact platform an ungated check exists to cover. `path.resolve` is
  // platform-dependent where this guard is not: on POSIX it treats `\\server\share\x.docx` as a
  // RELATIVE name and prepends cwd, and it collapses `//evil/share` to `/evil/share` — either way
  // the prefix the check looks for is gone before the check runs. Same idiom and same reason as
  // `integrations/node-binary.ts` and `documents/open.ts` (`assertSafePathPrefix`, applied to both
  // the raw and the resolved path).
  if (backupPath !== undefined) {
    const unsafe =
      rejectUnsafeWindowsPrefix(backupPath) ?? rejectUnsafeWindowsPrefix(path.resolve(backupPath));
    if (unsafe) throw Object.assign(new Error(unsafe), { code: "INVALID_PATH" });
  }

  // 1. Resolve document
  const r = requireDocument(safeDocId);
  if (!r) throw Object.assign(new Error("No document is open."), { code: "NO_DOCUMENT" });

  const { doc: ydoc, filePath } = r;

  // 2. Check preconditions
  const docState = getCurrentDoc(safeDocId);
  if (!docState) throw Object.assign(new Error("No document is open."), { code: "NO_DOCUMENT" });

  if (docState.format !== "docx") {
    throw Object.assign(
      new Error(`Apply changes is only supported for .docx files (this is ${docState.format}).`),
      { code: "UNSUPPORTED_FORMAT" },
    );
  }

  if (docState.source !== "file") {
    throw Object.assign(new Error("Cannot apply changes to uploaded files. Save to disk first."), {
      code: "INVALID_PATH",
    });
  }

  // Read-only is the user's stated intent and dominates everything below. This
  // is the only write path in the codebase that used to ignore it: the View
  // Changelog button and every `POST /api/open {readOnly:true}` produce a doc
  // that refuses `saveDocumentToDisk` and, until now, accepted an overwrite from
  // `tandem_applyChanges`.
  if (docState.readOnly) {
    throw Object.assign(new Error("Cannot apply changes to a read-only document."), {
      code: "READ_ONLY",
    });
  }

  // An unresolved keep-vs-reload choice blocks this the same way it blocks Ctrl+S and tandem_save
  // (#1238). `diskChanged` is the discriminator, not the flag's presence: an "unsaved-restore" over
  // an unchanged disk is unambiguous intent and stays permitted, mirroring `saveDocumentToDisk`
  // exactly. Claude has no surface that would even tell it a conflict is pending, so applying over
  // one is never a resolution.
  const conflict = narrowConflict(ydoc.getMap(Y_MAP_DOCUMENT_META).get(Y_MAP_EXTERNAL_CONFLICT));
  if (conflict?.diskChanged) {
    throw Object.assign(
      new Error("The file changed on disk. Resolve the conflict before applying changes."),
      { code: "EXTERNAL_CONFLICT" },
    );
  }

  // 3. Collect accepted suggestions.
  // `listAnnotations()` sanitizes legacy shapes through the same migration-log
  // relay (keyed on docHash(filePath)) the inline loop used, and skips
  // malformed rows that could never carry a valid suggestion range.
  const store = new YDocStore(ydoc, filePath, docState.id);
  const suggestions: AcceptedSuggestion[] = [];
  let pendingCount = 0;

  for (const ann of store.listAnnotations()) {
    if (ann.suggestedText === undefined) continue;
    if (ann.status === "pending") {
      pendingCount++;
      continue;
    }
    if (ann.status !== "accepted") continue;
    // #1770: no `resolvedBy` guard here, deliberately. Claude cannot produce an
    // `accepted` record carrying `suggestedText` — `transitionPending` refuses
    // that accept with `accept-refused/unapplied-suggestion` — so a
    // Claude-resolved record can never reach this loop, and a guard would match
    // nothing reachable.

    // Resolve CRDT positions, falling back to flat offsets
    let from = ann.range.from;
    let to = ann.range.to;
    if (ann.relRange) {
      const resolvedFrom = relPosToFlatOffset(ydoc, ann.relRange.fromRel);
      const resolvedTo = relPosToFlatOffset(ydoc, ann.relRange.toRel);
      // All-or-nothing: only use CRDT offsets if both resolve successfully
      if (resolvedFrom !== null && resolvedTo !== null) {
        if (resolvedFrom > resolvedTo) {
          // Concurrent edits moved anchors past each other — skip this annotation
          console.error(
            `[docx-apply] Inverted CRDT range for ${ann.id}: [${resolvedFrom}, ${resolvedTo}]; skipping`,
          );
          continue;
        }
        from = resolvedFrom;
        to = resolvedTo;
      }
    }

    const newText = ann.suggestedText ?? "";

    // The originating Word `w:id`, read off the record — never parsed out of
    // `ann.id` (#1682). Since #337 (2026-04-17) `importAnnotationId` mints
    // `import-${sha256(...).slice(0, 12)}`: a hash, so no format string can
    // recover the comment id from it, and the old `import-{commentId}-{ts}`
    // parse silently yielded `undefined` for every real import (12 hex chars,
    // no dash ⇒ `lastIndexOf("-") === -1`). That made the entire
    // `resolveWordComments` pass unreachable. `importSource.commentId` is
    // written at import (`docx-comments.ts`) and survives both
    // `sanitizeAnnotation`'s allowlist and the client's `promotedAnnotation`
    // spread, which is what makes the promote → suggest → accept → apply path
    // carry it this far.
    const importCommentId = ann.importSource?.commentId;

    suggestions.push({
      id: ann.id,
      from,
      to,
      newText,
      textSnapshot: ann.textSnapshot,
      // Must travel with the snapshot: the guard downstream compares against
      // it, and without this flag a truncated prefix reads as a mismatch and
      // rejects a suggestion whose text is intact (#1486).
      ...(ann.textSnapshotTruncated !== undefined
        ? { textSnapshotTruncated: ann.textSnapshotTruncated }
        : {}),
      importCommentId,
    });
  }

  if (suggestions.length === 0) {
    throw Object.assign(new Error("No accepted suggestions to apply."), { code: "NO_SUGGESTIONS" });
  }

  // 4. Get ydocFlatText and read the original file.
  //
  // The mtime guard runs HERE, immediately before the read whose bytes are rewritten, not up with
  // the other preconditions: the suggestion collection above is synchronous but
  // `applyTrackedChanges` below is not, and the value being protected is the file's content at read
  // time. Same 1-second tolerance and the same `Y_MAP_SAVED_AT_VERSION` baseline as
  // `saveDocumentToDisk` — fs.watch debounce plus an atomic rename cause minor drift.
  //
  // The stat is wrapped the way `saveDocumentToDisk` wraps its own. A `.docx` held open by Word
  // raises EPERM/EBUSY on Windows and a deleted or moved file raises ENOENT — both ordinary states,
  // and both would otherwise leave here as an unhandled fs error: an MCP protocol failure on one
  // side, and a 500 logged as "[Tandem] Unhandled API error" with a stack on the other, reporting
  // an expected condition as a Tandem crash in the one artefact (Copy Diagnostics) a user would
  // send us about it.
  //
  // Anything that is not ENOENT is re-thrown with its ORIGINAL errno code rather
  // than a code of our own, because EBUSY / EPERM / EACCES already map to
  // accurate labels (FILE_LOCKED, PERMISSION_DENIED) in `routes/_shared.ts`. A
  // new code would land on `default: INTERNAL` and say less.
  const meta = ydoc.getMap(Y_MAP_DOCUMENT_META);
  const lastSavedAt = meta.get(Y_MAP_SAVED_AT_VERSION) as number | undefined;
  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw Object.assign(new Error("The source file no longer exists."), {
        code: "SOURCE_MISSING",
      });
    }
    console.error("[docx-apply] Unexpected stat error for %s:", filePath, err);
    throw Object.assign(new Error("Cannot verify the file's state."), { code });
  }
  if (lastSavedAt && stat.mtimeMs > lastSavedAt + 1000) {
    throw Object.assign(
      new Error("The file was modified outside Tandem. Reload it before applying changes."),
      { code: "FILE_MODIFIED" },
    );
  }

  // The Y.Doc captured at step 1 may no longer be the room's document: the
  // `await fs.stat(filePath)` just above is the last await before this read,
  // and Hocuspocus replaces a room's Y.Doc in `onLoadDocument` (merge state,
  // `destroy()` the old instance, `documents.set(...)`), so an ordinary tab
  // open or stale-tab reconnect during that await would leave `extractText`
  // reading a DESTROYED instance — and `ydocFlatText` is what every accepted
  // suggestion's offsets are scored against, so stale text goes into the
  // user's .docx with no error. Identity, not presence: `?.` yields
  // `undefined`, which is never `=== ydoc`, so the removed-document case is
  // subsumed. Same class as #1657 (#2037).
  //
  // Three things that must not be "simplified" later:
  //   - This is NOT a pure read: `requireDocument` → `getOrCreateDocument`
  //     mints and installs a fresh empty Y.Doc when the registry entry
  //     survives but the provider map was emptied. Accepted — the answer is
  //     still "not the doc we captured", the refusal follows immediately, and
  //     this is the same call step 1 already makes.
  //   - It re-resolves by the CAPTURED room name (`docState.docName`), never by
  //     `safeDocId`. On the active-document default path `safeDocId` is
  //     `undefined`, so `requireDocument(safeDocId)` would resolve whatever is
  //     active NOW: a tab click or an MCP `tandem_open` landing during the
  //     `fs.stat` await moves `activeDocId`, and the guard would then compare a
  //     DIFFERENT room's Y.Doc against `ydoc` and refuse a call whose own
  //     document was never swapped. The room name pins the comparison to the
  //     document actually being applied.
  //   - It guards the capture→read pairing, not the whole call. The awaits
  //     after this read (`fs.readFile`, `applyTrackedChanges`, the backup/
  //     stat/write sequence) are deliberately unguarded: by then the text and
  //     the bytes are captured and mutually consistent, so a swap there cannot
  //     desync them.
  //
  // Refuse rather than re-extract: the suggestions' CRDT positions were
  // resolved against the old fragment at step 3, and a swap destroys it, so
  // re-extracting would score one half of the mapping against a different
  // document. The caller retries.
  if (requireDocument(docState.docName)?.doc !== ydoc) {
    throw Object.assign(new Error("The document was reloaded while applying changes. Try again."), {
      code: "RELOAD_IN_PROGRESS",
    });
  }

  const ydocFlatText = extractText(ydoc);
  const buffer = await fs.readFile(filePath);

  // 5. Apply tracked changes
  const result = await applyTrackedChanges(buffer, suggestions, {
    author: author ?? "Tandem Review",
    ydocFlatText,
  });

  // 6. Backup — avoid overwriting an existing backup from a previous apply
  //
  // `lstat`, not `access`, and the difference is the whole point. `access`
  // FOLLOWS symlinks, so a dangling symlink at the destination reported ENOENT,
  // took the "no existing backup" branch, and `copyFile` then wrote *through*
  // the link to whatever it pointed at — creating an attacker-chosen file with
  // the user's document in it. `lstat` sees the link itself.
  //
  // The catch is narrowed to ENOENT deliberately. A broad catch read an EACCES
  // on the parent as "no existing backup", which is the same swallow class as
  // the `slice(0, -0)` bug below: a failure that looks like a clean path.
  // Screen the destination's PARENT, not just its leaf.
  //
  // `lstat` below inspects the final component only, while `copyFile` resolves
  // every parent component — so `backupPath = /tmp/attacker-link/x.backup.docx`
  // still wrote the user's whole document wherever `attacker-link` pointed, and
  // reported the requested path back as though nothing had happened. Same
  // threat model as the leaf case and the same outcome.
  //
  // Caught by review, and it is the inconsistency that made it obvious: this
  // same change taught `convert.ts` and `annotations.ts` to canonicalize the
  // parent for exactly this reason, and the one file actually carrying the
  // symlink defect did not get it.
  let defaultBackup = resolvedBackupPath ?? filePath.replace(/\.docx$/i, ".backup.docx");
  try {
    const realParent = await fs.realpath(path.dirname(defaultBackup));
    const parentReason = rejectUnsafeWindowsPrefix(realParent);
    if (parentReason) throw Object.assign(new Error(parentReason), { code: "INVALID_PATH" });
    defaultBackup = path.join(realParent, path.basename(defaultBackup));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    throw Object.assign(
      new Error(`Backup directory does not exist: ${path.dirname(defaultBackup)}`),
      { code: "FILE_NOT_FOUND" },
    );
  }
  // A caller-named backup may not land in Tandem's app-data directory (#1123
  // item 31, review round 1): checked on the canonical path (the parent's
  // realpath, so `..`, a symlinked parent and a short name all resolve
  // first), before anything is written. The default backup sits beside the
  // document and is not caller-named, so it is not checked here.
  if (resolvedBackupPath !== undefined && (await isInsideAppDataDir(defaultBackup))) {
    throw Object.assign(
      new Error(
        "backupPath is inside Tandem's own data folder, which holds its settings. " +
          "Choose a folder outside it.",
      ),
      { code: "INVALID_PATH" },
    );
  }
  let resolvedBackup = defaultBackup;
  let existing: Stats | null = null;
  try {
    existing = await fs.lstat(resolvedBackup);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (existing?.isSymbolicLink()) {
    // Not a backup this tool wrote. Refusing costs a user who deliberately
    // symlinked the destination, so the message has to name the way out.
    throw Object.assign(
      new Error(
        `Backup destination ${path.basename(resolvedBackup)} is a symbolic link, which Tandem ` +
          "will not write through. Move or remove it, or pass an explicit `backupPath`.",
      ),
      { code: "BACKUP_SYMLINK" },
    );
  }
  if (existing) {
    // Something is already there — anything at all, not just a regular file, so
    // a directory does not fall through to `copyFile` and throw a raw EISDIR
    // that no error mapping below recognises. Keep the default name pointing at
    // the FIRST backup: `tandem_restoreBackup` lists and restores exactly the
    // name `docxSidecarBackupPath` derives, and derives it only, so a
    // uniquified sidecar is write-only.
    resolvedBackup = uniqueBackupPath(defaultBackup);
  }
  // COPYFILE_EXCL closes the check-then-act between the lstat above and this
  // write. On EEXIST, recompute from `defaultBackup` — never from the already-
  // uniquified name, which would compound toward ENAMETOOLONG (not an EEXIST,
  // so it would escape raw).
  resolvedBackup = await copyBackupExclusive(filePath, defaultBackup, resolvedBackup);
  // Verify backup size
  const [origStat, backupStat] = await Promise.all([fs.stat(filePath), fs.stat(resolvedBackup)]);
  if (origStat.size !== backupStat.size) {
    throw Object.assign(new Error("Backup verification failed: file sizes do not match."), {
      code: "BACKUP_FAILED",
    });
  }

  // 7. Pre-overwrite snapshot of the on-disk original, then write.
  //
  // The `.backup.docx` sidecar above is NOT a substitute, and it was this
  // path's only net. It lands wherever the CALLER says — next to the user's
  // document by default, or at any `backupPath` an MCP client supplies — so
  // it is easy to delete, move or lose, and it is not swept or capped.
  // `snapshotBeforeFirstWrite` is the same once-per-path-per-run
  // mechanism every other write path calls, stored in app data, size-capped and
  // swept — and it is format-agnostic, so a `.docx` restores byte-identical.
  // Never throws: a snapshot failure must not block the write, since the
  // in-memory edits are the newer data.
  await snapshotBeforeFirstWrite(filePath, {
    appDataDir: resolveAppDataDir(),
    documentId: docState.id,
  });

  // 8. Write modified .docx
  //
  // `Y_MAP_SAVED_AT_VERSION` is deliberately NOT re-baselined here, unlike every
  // other write path. An earlier revision of this PR did re-baseline it, on the
  // reasoning that a path's own write should not read as an external change —
  // which is true everywhere else and wrong here.
  //
  // What went on disk is tracked-changes markup (`w:ins` / `w:del`). The
  // in-memory Y.Doc still holds the PRE-apply body and cannot represent
  // revisions at all: mammoth silently accepts every insertion and discards
  // every deletion on import, which is why `docx-lost-features.ts` exists. So
  // between this write and the watcher's reload, the Y.Doc is genuinely STALE
  // relative to the file, and an explicit Ctrl+S in that window would export it
  // over the revisions that were just written.
  //
  // The stale baseline is what makes `saveDocumentToDisk`'s
  // `stat.mtimeMs > lastSavedAt + 1000` fire and refuse that save. The refusal
  // is correct. The reload re-baselines when it lands.
  await atomicWriteBuffer(filePath, result.buffer);

  // 9. Build result
  const output: ApplyChangesResult = {
    applied: result.applied,
    rejected: result.rejected,
    rejectedDetails: result.rejectedDetails,
    commentsResolved: result.commentsResolved,
    backupPath: resolvedBackup,
  };

  if (pendingCount > 0) {
    output.pendingWarning = `${pendingCount} suggestion(s) are still pending review and were not applied.`;
  }

  return output;
}

/**
 * The `{name}.backup.docx` sidecar as a listable backup entry, or null when the
 * document is not a .docx or has no sidecar beside it.
 *
 * Lives HERE, in the tool's own response mapping, and never inside
 * `listDocBackups` — that function also serves GET /api/backups, which feeds
 * the editor's Version history (whose `.docx` gap is moot while `.docx` ships
 * dark, ADR-053).
 *
 * `lstat` + `isFile()` only: a symlinked sidecar is not listed. The named
 * restore refuses it too, at the open syscall.
 */
async function docxSidecarEntry(filePath: string): Promise<DocBackupSnapshot | null> {
  const sidecar = docxSidecarBackupPath(filePath);
  if (!sidecar) return null;
  try {
    const st = await fs.lstat(sidecar);
    if (!st.isFile()) return null;
    return {
      name: path.basename(sidecar),
      timestamp: new Date(st.mtimeMs).toISOString(),
      size: st.size,
      kind: "disk",
    };
  } catch {
    // No sidecar is the normal case, not an error.
    return null;
  }
}

// ---------------------------------------------------------------------------
// MCP tool registration
// ---------------------------------------------------------------------------

export function registerApplyTools(server: McpServer): void {
  // `.docx`-only, so it is not registered while `.docx` ships dark (ADR-053).
  // Only this call is gated: `tandem_restoreBackup` below serves every format.
  // Its `/api/apply-changes` twin stays mounted and is inert: it needs an open `.docx`.
  if (docxEnabled())
    server.tool(
      "tandem_applyChanges",
      "EXPERIMENTAL. Apply all accepted suggestions to the .docx file as tracked changes " +
        "(w:del + w:ins). It refuses documents whose flat text it cannot reproduce; some Word " +
        "documents are a known limitation. " +
        "Creates a backup before writing. Only works on .docx files opened from disk.",
      {
        documentId: z.string().optional().describe("Target document ID (defaults to active doc)"),
        author: z
          .string()
          .optional()
          .describe("Author name for tracked changes (default: 'Tandem Review')"),
        backupPath: z
          .string()
          .optional()
          .describe("Custom backup path (default: {name}.backup.docx)"),
      },
      withErrorBoundary("tandem_applyChanges", async (args, caller) => {
        // Checked on the basename, the id the core acts on (#2358): a check on
        // the raw string and a write on its basename could name two documents.
        const givenId = args.documentId !== undefined ? path.basename(args.documentId) : undefined;
        return ownedWrite(
          caller,
          "tandem_applyChanges",
          { given: args.documentId, resolve: () => writeTarget(givenId) },
          async (documentId) => {
            try {
              const result = await applyChangesCore(documentId, args.author, args.backupPath);
              return mcpSuccess(result);
            } catch (err) {
              const e = err as Error & { code?: string };
              // `noClaim`: decided by the arguments or by what kind of document
              // this is, so with ownership on they leave no claim behind.
              if (e.code === "NO_DOCUMENT") return noClaim(noDocumentError());
              if (e.code === "NO_SUGGESTIONS") return mcpError("NO_SUGGESTIONS", e.message);
              if (e.code === "UNSUPPORTED_FORMAT")
                return noClaim(mcpError("FORMAT_ERROR", e.message));
              // A UNC `backupPath` or an upload/scratchpad source: a path the caller
              // must change, answered with the same code every tool uses for it
              // (#1823). It was FORMAT_ERROR, which is not what either condition is.
              if (e.code === "INVALID_PATH") return noClaim(mcpError("INVALID_PATH", e.message));
              // The backup directory does not exist (`applyChangesCore` throws it
              // before touching anything). With no arm it rethrew as INTERNAL_ERROR.
              if (e.code === "FILE_NOT_FOUND") return mcpError("FILE_NOT_FOUND", e.message);
              if (e.code === "BACKUP_FAILED") return mcpError("BACKUP_FAILED", e.message);
              // Its own internal code, and it must stay distinguishable on BOTH
              // surfaces: the `/api` label table keys on it. Collapsing it onto
              // BACKUP_FAILED is the mistake this line used to make: it would put
              // "move the symlink or pass a different backupPath", which the caller
              // CAN fix and should retry, in the same bucket as a failed size
              // verification, which it must not retry.
              if (e.code === "BACKUP_SYMLINK") return mcpError("INVALID_PATH", e.message);
              // The write guards (#1448 W1). Every one of these is an expected policy
              // refusal, so it has to come back as a structured error the AI can read
              // and act on. Rethrowing would surface "the file changed on disk" as an
              // unhandled MCP protocol failure.
              if (e.code === "READ_ONLY") return noClaim(mcpError("READ_ONLY", e.message));
              if (e.code === "EXTERNAL_CONFLICT") return mcpError("EXTERNAL_CONFLICT", e.message);
              if (e.code === "FILE_MODIFIED") return mcpError("FILE_MODIFIED", e.message);
              if (e.code === "SOURCE_MISSING") return mcpError("SOURCE_MISSING", e.message);
              // A concurrent Hocuspocus Y.Doc swap mid-apply (#2037). Without this arm
              // the refusal escapes as an unhandled MCP protocol failure — exactly what
              // the comment above forbids. Reuses the existing wire code: a doc swap is
              // a reload in the caller's terms, and `routes/_shared.ts` already maps it
              // to 409 on the `/api` side.
              if (e.code === "RELOAD_IN_PROGRESS") return mcpError("RELOAD_IN_PROGRESS", e.message);
              // A locked or unreadable source keeps its own errno rather than a code of
              // ours, so it is matched by code here too — same reasoning as the stat guard.
              // A permission refusal is not a lock (#1823), the same split `tandem_open`
              // and `tandem_save` draw; see `lockOrPermissionCode` for Windows' EPERM.
              const lockOrPermission = lockOrPermissionCode(e as NodeJS.ErrnoException);
              if (lockOrPermission) return mcpError(lockOrPermission, e.message);
              throw err;
            }
          },
        );
      }),
    );
  const RESTORE_PASS_THROUGH = [
    "RELOAD_IN_PROGRESS",
    "BACKUP_FAILED",
    "FILE_TOO_LARGE",
    "PARSE_BUSY",
    "CONFLICT",
  ] as const;
  server.tool(
    "tandem_restoreBackup",
    "Restore a document from a backup. Tandem snapshots a document's on-disk bytes before its " +
      `first overwrite each server run and before every restore (${docxEnabled() ? ".md/.txt/.docx" : ".md/.txt"}), ` +
      "and keeps .md/.txt unsaved edits that tandem_open force, a restore or tandem_close discarded. " +
      "Call without `backup` to list available " +
      "snapshots (newest first), then call again with `backup` set to a snapshot name to restore " +
      "it. " +
      (docxEnabled()
        ? "For .docx the list also includes the {name}.backup.docx sidecar written by " +
          "tandem_applyChanges, listed last; restore it by name like any snapshot. "
        : "") +
      "Restoring overwrites the file on disk with the snapshot and reloads the open document in " +
      "place; annotations are preserved and re-anchored. The bytes it overwrites are snapshotted " +
      "first, and unsaved in-memory edits it discards are kept as a backup named in the result as " +
      "backupKept (each entry's kind says which: disk or unsaved); if that backup cannot be kept, " +
      "nothing is restored and the call answers BACKUP_FAILED. Refused for read-only, uploaded and " +
      "scratchpad documents. A .pmd restore replaces only the text and never writes the file.",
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

        // One code path for every format (#1768). .docx gains the same
        // pre-overwrite doc-backups snapshots as .md/.txt (#1086 extended), and
        // the {name}.backup.docx sidecar tandem_applyChanges writes is an
        // ordinary NAMED entry in that same list — restored, like any snapshot,
        // only through restoreDocumentFromBackup. The no-`backup` call lists and
        // never writes; it used to fall through to a private copy-back that
        // ignored readOnly and every other guard.
        try {
          if (args.backup === undefined) {
            if (docState.source !== "file") {
              return mcpError(
                "INVALID_PATH",
                "Uploaded documents and scratchpads have no on-disk backups.",
              );
            }
            const backups = await listDocBackups(filePath, resolveAppDataDir());
            // Append the sidecar LAST, after the mtime-sorted snapshots, and do
            // NOT re-sort the merged array. The sidecar's timestamp is an mtime
            // on a file in the user's own document directory, settable by any
            // local process; a re-sort would let it take index 0 of a list this
            // response tells an agent to trust.
            const sidecar = await docxSidecarEntry(filePath);
            if (sidecar) backups.push(sidecar);
            if (backups.length === 0) {
              return mcpError(
                "FILE_NOT_FOUND",
                `No backups found for ${path.basename(filePath)}. Tandem snapshots a ` +
                  "document's on-disk bytes before its first overwrite each server run and " +
                  "before every restore, and keeps unsaved edits a Claude reload, restore or " +
                  "close discarded." +
                  (docState.format === "docx"
                    ? " tandem_applyChanges also writes a {name}.backup.docx sidecar beside the " +
                      "document, which is listed here whenever it exists."
                    : ""),
              );
            }
            return mcpSuccess({
              filePath,
              backups,
              message:
                "Snapshots listed newest first." +
                (sidecar
                  ? " The {name}.backup.docx sidecar is listed last and is not a Tandem-managed" +
                    " snapshot."
                  : "") +
                " Call tandem_restoreBackup again with `backup` set to one of these names to" +
                " restore it.",
            });
          }
          // ADR-057: unsaved edits the restore discards are kept as a backup
          // first; a backup that cannot be kept refuses with nothing written.
          const { unsavedEditsKept, ...result } = await restoreDocumentFromBackup(
            docState.id,
            path.basename(args.backup),
            { keepUnsavedEdits: true },
          );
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
          // into (#1823: the same code list mode and tandem_applyChanges give
          // it). It is decided by the document's source, fixed at open, so it
          // leaves no claim (#2358).
          if (e.code === "INVALID_PATH") return noClaim(mcpError("INVALID_PATH", e.message));
          // A symlinked sidecar — or a FIFO / directory wearing the sidecar's name
          // — is a path refusal the caller can act on, not a format problem. It
          // is decided by the disk, so a claim made by this call is kept.
          if (e.code === "BACKUP_SYMLINK" || e.code === "BACKUP_NOT_A_FILE") {
            return mcpError("INVALID_PATH", e.message);
          }
          if (e.code === "UNSUPPORTED_FORMAT") return noClaim(mcpError("FORMAT_ERROR", e.message));
          if (e.code === "READ_ONLY") return noClaim(mcpError("READ_ONLY", e.message));
          // BACKUP_FAILED, FILE_TOO_LARGE (#1982), CONFLICT (#2605): refused before the write.
          const passThrough = RESTORE_PASS_THROUGH.find((code) => code === e.code);
          if (passThrough) return mcpError(passThrough, e.message);
          throw err;
        }
      }
    }),
  );
}
