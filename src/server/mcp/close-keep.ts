/**
 * Who keeps a closing document's unsaved edits, and whether (ADR-057). Moved
 * out of `document-service.ts`, which is at its size ceiling.
 */

import { isDirty } from "../documents/dirty.js";
import {
  type KeepActor,
  type KeptBackup,
  keepUnsavedEdits,
  notifyUnsavedEditsKept,
} from "../documents/keep-unsaved.js";
import type { OpenDoc } from "../documents/registry.js";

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
