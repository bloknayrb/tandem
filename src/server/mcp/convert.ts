import fs from "fs/promises";
import path from "path";
import { openFromDisk } from "../documents/open.js";
import { snapshotBeforeFirstWrite } from "../file-io/doc-backup.js";
import { atomicWrite, derivedFileModeCeiling } from "../file-io/index.js";
import { resolveAppDataDir } from "../platform.js";
import { getOrCreateDocument } from "../yjs/provider.js";
import { extractMarkdown } from "./document-model.js";
import { getCurrentDoc } from "./document-service.js";

export interface ConvertResult {
  outputPath: string;
  documentId: string;
  fileName: string;
}

/**
 * Classify a "no permission on the output directory" failure, whichever syscall
 * happened to trip on it.
 *
 * `findAvailablePath`'s `fs.access` probe and `atomicWrite`'s write are two
 * mouths of ONE funnel: Tandem cannot write beside the document. Which fails
 * first is ACL-shape- and platform-dependent, so classifying only one leaves
 * the other reporting the same user-visible cause as something else. Measured
 * on Windows 11 (26200), unprivileged: with `icacls <dir> /deny <sid>:(WD,AD)`
 * (the ORDINARY read-but-not-write directory) `fs.access` answers ENOENT and
 * the failure lands on `atomicWrite`'s writeFile as EPERM.
 *
 * Unclassified, that falls into `_shared.ts`'s shared `EBUSY`/`EPERM` → 423
 * arm, whose detail `sendApiError` OVERRIDES with "File is locked by another
 * program." Nothing is locked, so the user retries and fails forever.
 *
 * Fixed at the throw site rather than in `_shared.ts`: that 423 arm is right for
 * its other producers, where `EPERM` really does mean a Windows sharing
 * violation. POSIX reports `EACCES` for these same conditions and already
 * mapped correctly (403); this makes Windows agree.
 *
 * Returns the error to THROW: anything that is not a permission errno comes back
 * untouched, so the caller's `throw` re-raises the original unchanged.
 */
function asOutputPermissionError(err: unknown, outputDir: string): unknown {
  const code = (err as NodeJS.ErrnoException).code;
  if (code !== "EACCES" && code !== "EPERM") return err;
  return Object.assign(new Error(`Permission denied writing to output directory: ${outputDir}`), {
    code: "PERMISSION_DENIED",
  });
}

/**
 * Find an available output path, appending `-1`, `-2`, etc. if the base already exists.
 */
async function findAvailablePath(basePath: string): Promise<string> {
  const dir = path.dirname(basePath);
  const ext = path.extname(basePath);
  const name = path.basename(basePath, ext);

  // `fs.access` follows symlinks, so a dangling link at `candidate` reports
  // ENOENT and this returns it as "available". That is safe HERE and it is
  // worth writing down why, because the rule this file's other fix established
  // is that `fs.access` as an existence probe is a symlink-follow wherever the
  // answer decides what gets written: `atomicWrite` writes a temp sibling and
  // RENAMES, and rename replaces a symlink rather than writing through it. The
  // barrier is the write mechanism, not this check — so if `atomicWrite` ever
  // stops being rename-based, this needs an `lstat`.
  const MAX_ATTEMPTS = 1000;
  let candidate = basePath;
  let counter = 0;

  while (counter < MAX_ATTEMPTS) {
    try {
      await fs.access(candidate);
      // File exists, try next
      counter++;
      candidate = path.join(dir, `${name}-${counter}${ext}`);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return candidate;
      // Second mouth of the funnel (see `asOutputPermissionError`). "Permission
      // errors should propagate" was right that this must not be swallowed —
      // but propagating it UNCLASSIFIED is what produced the wrong `/api`
      // answer, so classify on the way out. Everything else re-raises as-is.
      throw asOutputPermissionError(err, dir);
    }
  }
  throw Object.assign(new Error("Could not find an available filename after 1000 attempts."), {
    code: "CONFLICT",
  });
}

/**
 * The editor's Save As for a `.pmd` (`POST /api/convert`): write its body as
 * Markdown beside the file and open the copy as a new tab. A `.pmd` saves only
 * on Save, and a save that refuses (the file changed into something Tandem can't
 * merge into) would otherwise leave its edits with nowhere to go. The
 * destination is derived, never caller-named, and never overwrites (#1654).
 */
export async function convertToMarkdown(documentId?: string): Promise<ConvertResult> {
  const docState = getCurrentDoc(documentId);
  if (!docState) {
    throw Object.assign(
      new Error("No document is open, or documentId names a document that is not open."),
      { code: "NO_DOCUMENT" },
    );
  }
  if (docState.format !== "pmd") {
    throw Object.assign(new Error("Only .pmd documents can be converted to Markdown."), {
      code: "UNSUPPORTED_FORMAT",
    });
  }

  // Uploaded files don't have a real disk path
  if (docState.source === "upload") {
    throw Object.assign(
      new Error("Uploaded files cannot be converted — no disk location to write the .md file."),
      { code: "INVALID_PATH" },
    );
  }

  const doc = getOrCreateDocument(docState.id);
  const markdown = extractMarkdown(doc);

  // Guard against empty conversion (an empty document or unpopulated Y.Doc)
  if (!markdown.trim()) {
    throw Object.assign(
      new Error(
        "Conversion produced empty output — the document may not contain extractable text.",
      ),
      { code: "EMPTY_CONVERSION" },
    );
  }

  const sourceDir = path.dirname(docState.filePath);
  const baseName = path.basename(docState.filePath, path.extname(docState.filePath));

  // Avoid overwriting existing files
  const resolvedOutput = await findAvailablePath(path.join(sourceDir, `${baseName}.md`));

  // findAvailablePath is best-effort TOCTOU — a file created between its check
  // and this write would be clobbered. The snapshot no-ops when the path is
  // (still) free, so this only costs anything in exactly the racy case.
  try {
    await snapshotBeforeFirstWrite(resolvedOutput, { appDataDir: resolveAppDataDir() });
    // #2266: the output is the document's content, so it is no more readable
    // to group/other than the source document (owner keeps read/write).
    await atomicWrite(resolvedOutput, markdown, {
      maxMode: await derivedFileModeCeiling(docState.filePath),
    });
  } catch (err: unknown) {
    // The other mouth of the funnel, and the more reachable one: a directory the
    // user can read but not write. See `asOutputPermissionError`. Non-permission
    // write failures (ENOSPC, EROFS, …) re-raise unchanged and stay
    // INTERNAL_ERROR / 500, which is right.
    throw asOutputPermissionError(err, path.dirname(resolvedOutput));
  }

  // Open the new file in Tandem — include outputPath in error if this fails
  try {
    const openResult = await openFromDisk(resolvedOutput);
    return {
      outputPath: resolvedOutput,
      documentId: openResult.documentId,
      fileName: openResult.fileName,
    };
  } catch (err) {
    throw Object.assign(
      new Error(
        `Markdown written to ${resolvedOutput} but failed to open: ${(err as Error).message}`,
      ),
      { code: "OPEN_FAILED" },
    );
  }
}
