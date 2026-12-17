/**
 * Who keeps a closing document's unsaved edits, and whether (ADR-057). Moved
 * out of `document-service.ts`, which is at its size ceiling.
 */

import { EXPLICIT_SAVE_FORMATS } from "../../shared/constants.js";
import { isDirty } from "../documents/dirty.js";
import {
  type KeepActor,
  type KeptBackup,
  keepUnsavedEdits,
  notifyUnsavedEditsKept,
} from "../documents/keep-unsaved.js";
import type { OpenDoc } from "../documents/registry.js";

type CloseOpts = { keepUnsavedEdits?: boolean } | undefined;

/**
 * Does this close keep the unsaved edits first? When the caller asked, and always
 * for a file of an explicit-save format (`.pmd`) with edits not yet saved into it.
 */
export function keepsEditsOnClose(
  asked: boolean | undefined,
  id: string,
  docState: OpenDoc,
): boolean {
  if (asked === true) return true;
  return docState.source === "file" && EXPLICIT_SAVE_FORMATS.has(docState.format) && isDirty(id);
}

/**
 * Whose close it is: `tandem_close` asks to keep (Claude's); a close that did
 * not ask is the editor's (`POST /api/close` on a dirty `.pmd`), so its keep is
 * the user's own and never lands in `kept-unseen.json` or credits Claude.
 */
export function closeKeepActor(opts: CloseOpts): KeepActor {
  return opts?.keepUnsavedEdits === true ? "claude" : "user";
}

/** Keep the edits a close discards, as the closer's own keep. */
export function keepOnClose(
  filePath: string,
  edits: string,
  opts: CloseOpts,
): Promise<KeptBackup | undefined> {
  return keepUnsavedEdits(filePath, edits, undefined, undefined, closeKeepActor(opts));
}

/** After a close that kept edits: only Claude's close is news; the editor tells its own user. */
export function notifyCloseKept(
  id: string,
  closedPath: string,
  kept: KeptBackup,
  opts: CloseOpts,
): void {
  if (closeKeepActor(opts) === "claude") notifyUnsavedEditsKept(id, closedPath, "close", kept);
}
