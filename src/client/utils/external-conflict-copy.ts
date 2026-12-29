/**
 * What the "changed on disk" question says, shared by the banner and the
 * compare window so the two can never disagree about what a choice does.
 */

import { keepsUnsavedEditsOnDiscard, SAVEABLE_FORMATS } from "../../shared/constants";
import type { ExternalConflictState } from "../../shared/types";

/** The facts about a document that decide what Keep and Reload do to it. */
export interface ConflictDoc {
  fileName: string;
  format: string;
  source: string;
  readOnly: boolean;
  /** A `.pmd` on disk that a save would refuse. Only a comparison finds out, so the banner leaves it out. */
  diskUnsafe?: boolean;
}

export function conflictMessage(conflict: ExternalConflictState, doc: ConflictDoc): string {
  const { fileName, format, source, readOnly, diskUnsafe } = doc;
  /**
   * Formats with NO path back to disk: the server refuses every save for them.
   * Keeping edits on one of these means keeping them in this session only, which
   * the default copy would otherwise misdescribe as "your next save overwrites
   * the disk changes" (#1238). Reads the shared set the server gates on rather
   * than re-listing formats here, which would be a second source of truth.
   */
  const cannotSave = !SAVEABLE_FORMATS.has(format);
  // A read-only document of a saveable format has no next save either: keeping
  // the edits keeps them in this session, and Keep takes no disk backup.
  if (readOnly && !cannotSave) {
    return conflict.kind === "external-edit"
      ? `${fileName} changed on disk while you have unsaved edits. This document is read-only, so keeping your edits keeps them in this session only; reloading discards them.`
      : `Unsaved edits for ${fileName} were restored from your last session. This document is read-only, so keeping them keeps them in this session only. Reload to start fresh from the file on disk (discards them).`;
  }
  if (cannotSave) {
    return conflict.kind === "external-edit"
      ? `${fileName} changed on disk while you have unsaved edits. Tandem can't write this file type back to disk, so keeping your edits keeps them in this session only — the file itself will still hold the disk version. Reloading discards your unsaved edits.`
      : `Unsaved edits for ${fileName} were restored from your last session. Tandem can't write this file type back to disk, so keeping them keeps them in this session only. Reload to start fresh from the file on disk (discards them).`;
  }
  /**
   * Whether Reload keeps the unsaved edits as a backup first: the same shared
   * predicate the server keeps them by, so the copy can never promise a backup
   * the server does not make (an upload).
   */
  const reloadKeepsEdits = keepsUnsavedEditsOnDiscard({ format, source, readOnly });
  return conflict.kind === "external-edit"
    ? externalEditMessage(
        fileName,
        diskUnsafe ? KEEP_UNSAVEABLE : keepMeans(format, source),
        reloadKeepsEdits,
      )
    : restoredMessage(fileName, conflict.diskChanged === true, reloadKeepsEdits);
}

/**
 * What Keep means for the next save. A .pmd save writes only its body and
 * keeps the file's other sections (pictures, styles, comments) from the disk,
 * where a comment on text the edit took away can only keep its nearest place.
 * Keep backs up the version on disk first when the document is a real file.
 */
function keepMeans(format: string, source: string): string {
  const [clause, backup] =
    format === "pmd"
      ? [
          "your text replaces the file's text the next time you press Save, and the file's comments on text you replaced may lose their place",
          " (the version on disk is kept in Version history first)",
        ]
      : ["your next save overwrites the disk changes", ", which are kept in Version history first"];
  return source === "file" ? clause + backup : clause;
}

const KEEP_UNSAVEABLE =
  "your text stays open here, but Tandem can't save it into the file as it is now on disk";

function externalEditMessage(fileName: string, keep: string, reloadKeepsEdits: boolean): string {
  const reload = reloadKeepsEdits
    ? "reloading keeps your unsaved edits in Version history."
    : "reloading discards your unsaved edits.";
  return `${fileName} changed on disk while you have unsaved edits. Keeping your edits means ${keep}; ${reload}`;
}

function restoredMessage(
  fileName: string,
  diskChanged: boolean,
  reloadKeepsEdits: boolean,
): string {
  const reload = reloadKeepsEdits ? "they're kept in Version history" : "discards them";
  return diskChanged
    ? `Unsaved edits for ${fileName} were restored from your last session, but the file also changed on disk. Keep your restored edits, or reload the file from disk (${reload})?`
    : `Unsaved edits for ${fileName} were restored from your last session. Keep them, or reload fresh from the file on disk (${reload})?`;
}
