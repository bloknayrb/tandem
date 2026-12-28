/**
 * Arming the auto-save loop.
 *
 * Its own module (ADR-034 Unit 7a) rather than a name on the open seam: both
 * the open pipeline and the reload family arm it, so leaving it in either one
 * would have put an implementation detail on a published surface and made the
 * other import it from a module it otherwise has no business reading.
 */

import { generateNotificationId } from "../../shared/utils.js";
import { autoSaveAllToDisk } from "../mcp/document-service.js";
import { pushNotification } from "../notifications.js";
import { isAutoSaveRunning, saveSession, startAutoSave } from "../session/manager.js";
import { getOrCreateDocument } from "../yjs/provider.js";
import { readPendingConflict } from "./conflict.js";
import { isDirty } from "./dirty.js";
import { mayBeReopened } from "./just-opened.js";
import { getOpenDocs, isStillOpenAs, type OpenDoc } from "./registry.js";
import { ensureScratchpadSaves } from "./scratchpad-saves.js";

/** Write one open document's session, with what a reopen needs to know about its unsaved state. */
export async function saveDocumentSession(
  docId: string,
  { filePath, format }: Pick<OpenDoc, "filePath" | "format">,
  opts?: { skipIfUnchanged?: boolean },
): Promise<void> {
  const doc = getOrCreateDocument(docId);
  await saveSession(filePath, format, doc, {
    dirty: isDirty(docId),
    conflict: readPendingConflict(doc),
    stillOpen: () => isStillOpenAs(docId, filePath),
    ...opts,
  });
}

/**
 * False for a file opened seconds ago that could not be recorded as such: the
 * crash saves retry that. Unsaved edits are saved whatever the list says.
 */
export function mayHaveSession(docId: string, { filePath }: OpenDoc): boolean {
  return mayBeReopened(filePath) || isDirty(docId);
}

export function ensureAutoSave(): void {
  if (isAutoSaveRunning()) return;
  startAutoSave(async () => {
    // Session saves (all documents — preserves CRDT state for restart recovery).
    // A document whose session is provably current is left alone, and rewritten
    // at least every five minutes anyway (`session/save-skip.ts`).
    // `dirty` rides along (#1069) so reopen can tell whether the session holds
    // unsaved edits — the restore-vs-reload prompt keys off it. `conflict`
    // rides along too (#1238): this pass runs BEFORE autoSaveAllToDisk below,
    // so on a conflicted document it is the writer that persists the pending
    // keep-vs-reload choice across a restart.
    //
    // Per-document try/catch (#1750): without it one throwing document — an
    // `ENAMETOOLONG` session key was the reported instance — aborted the loop,
    // so every document after it in iteration order silently never got a
    // session write AND `autoSaveAllToDisk` below never ran, suppressing the
    // entire 60 s disk flush for every open document until that tab was closed.
    // That is why #1750 reads as "cannot save".
    let failures = 0;
    for (const [docId, state] of getOpenDocs()) {
      if (!mayHaveSession(docId, state)) continue;
      try {
        await saveDocumentSession(docId, state, { skipIfUnchanged: true });
      } catch (err) {
        failures++;
        console.error("[AutoSave] saveSession failed for %s:", state.filePath, err);
      }
    }
    if (failures > 0) {
      // One deduped notification per tick, not per document. A persistent
      // failure still pushes one record per 60 s into the 50-entry ring.
      pushNotification({
        id: generateNotificationId(),
        type: "general-error",
        severity: "warning",
        message: `Could not save ${failures} document session${failures === 1 ? "" : "s"}. Recovery state may be out of date.`,
        dedupKey: "session-save-failed",
        timestamp: Date.now(),
      });
    }
    // Disk saves (eligible .md/.txt documents only)
    await autoSaveAllToDisk();
  });
  // After the start above: the scratchpad timer stops itself when this one is off.
  ensureScratchpadSaves();
}
