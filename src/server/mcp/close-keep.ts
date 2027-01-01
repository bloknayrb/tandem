/**
 * Who keeps a closing document's unsaved edits, and whether (ADR-057). Moved
 * out of `document-service.ts`, which is at its size ceiling.
 */

import path from "path";
import type * as Y from "yjs";
import type { ExternalConflictState } from "../../shared/types.js";
import { isDirty } from "../documents/dirty.js";
import {
  type KeepActor,
  type KeptBackup,
  keepUnsavedEdits,
  notifyUnsavedEditsKept,
  reportKeptBackupOnFailure,
} from "../documents/keep-unsaved.js";
import type { OpenDoc } from "../documents/registry.js";
import { saveSession } from "../session/manager.js";

/** `closeDocumentById`'s options. */
export interface CloseOpts {
  /**
   * Keep the document's unsaved edits as a backup before the close discards
   * them (ADR-057). Passed by `tandem_close`; a dirty `.pmd` is kept on every
   * close, `POST /api/close` included (`keepsEditsOnClose`).
   */
  keepUnsavedEdits?: boolean;
  /** The user agreed to lose a dirty `.pmd`'s edits after a refused close. */
  discardUnsavedEdits?: boolean;
}

/**
 * Does this close keep the unsaved edits first? When the caller asked, and
 * always for a `.pmd` file with edits not yet saved into it, unless the user
 * agreed to lose them after a close refused for want of a backup.
 */
export function keepsEditsOnClose(
  opts: CloseOpts | undefined,
  id: string,
  docState: OpenDoc,
): boolean {
  if (opts?.keepUnsavedEdits === true) return true;
  if (opts?.discardUnsavedEdits === true) return false;
  return docState.source === "file" && docState.format === "pmd" && isDirty(id);
}

/**
 * Whose close it is: `tandem_close` asks to keep (Claude's); a close that did
 * not ask is the editor's (`POST /api/close` on a dirty `.pmd`), so its keep is
 * the user's own and never lands in `kept-unseen.json` or credits Claude.
 */
export function closeKeepActor(opts: CloseOpts | undefined): KeepActor {
  return opts?.keepUnsavedEdits === true ? "claude" : "user";
}

/** Keep the edits a close discards, as the closer's own keep. */
export function keepOnClose(
  filePath: string,
  edits: string,
  opts: CloseOpts | undefined,
): Promise<KeptBackup | undefined> {
  return keepUnsavedEdits(filePath, edits, undefined, undefined, closeKeepActor(opts));
}

/** After a close that kept edits: only Claude's close is news; the editor tells its own user. */
export function notifyCloseKept(
  id: string,
  closedPath: string,
  kept: KeptBackup,
  opts: CloseOpts | undefined,
): void {
  if (closeKeepActor(opts) === "claude") notifyUnsavedEditsKept(id, closedPath, "close", kept);
}

/**
 * Why a close was refused when the session that would hold the edits could not
 * be written. Names the backup too, when this close had already made one.
 */
export function sessionNotKeptMessage(
  id: string,
  filePath: string,
  kept: KeptBackup | undefined,
  opts: CloseOpts | undefined,
): string {
  const err = new Error("Couldn't keep the unsaved edits, so the document was not closed.");
  reportKeptBackupOnFailure(err, id, filePath, "close", kept, { actor: closeKeepActor(opts) });
  return err.message;
}

/**
 * Write the session of a closing document that has no other copy of its
 * unsaved edits: a conflict is pending, or a read-only file refused them. The
 * user was told they are kept, so a failed write refuses the close
 * ("refused"), like a failed backup, unless the user has already agreed to
 * lose them ("not-kept": the caller deletes the older session on disk, which
 * would reopen the document). "edits-kept": the session holds unsaved edits.
 */
export async function writeKeptSession(
  id: string,
  docState: OpenDoc,
  doc: Y.Doc,
  conflict: ExternalConflictState | undefined,
  opts: CloseOpts | undefined,
): Promise<"edits-kept" | "refused" | "not-kept" | undefined> {
  const dirty = isDirty(id);
  try {
    await saveSession(docState.filePath, docState.format, doc, { dirty, conflict });
    return dirty ? "edits-kept" : undefined;
  } catch (err) {
    console.error("[Tandem] Closing %s: its unsaved-edits session write failed:", id, err);
    if (!dirty) return undefined;
    return opts?.discardUnsavedEdits === true ? "not-kept" : "refused";
  }
}

/** Say in the log why a closed document's session stays. */
export function logKeptSession(closedPath: string, conflict: boolean, readOnly: boolean): void {
  console.warn(
    "[Tandem] Keeping the session for %s: closed with %s, so the session holds the only copy of its unsaved edits.",
    path.basename(closedPath),
    conflict
      ? "an unresolved external conflict"
      : readOnly
        ? "edits a read-only file refused"
        : "unsaved edits that were not backed up",
  );
}

/** What a close's answer says about the edits it kept: nothing when it kept none. */
export function keptFields(
  unsavedEditsKept: KeptBackup | undefined,
  editsInSession: boolean,
): { unsavedEditsKept?: KeptBackup; sessionKept?: true } {
  return {
    ...(unsavedEditsKept ? { unsavedEditsKept } : {}),
    ...(editsInSession ? { sessionKept: true } : {}),
  };
}
