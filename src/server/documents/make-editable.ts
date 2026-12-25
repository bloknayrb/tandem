/**
 * The status bar's "Make editable" and "Edit a copy" (#1590).
 *
 * While a document is open, this is the only way its read-only flag is cleared:
 * no MCP tool, second open or reload does it. Closing the tab ends the flag with
 * it; a file inside the installed app then opens read-only again by itself
 * (`isInstalledFile`), and the user's own file opens normally.
 */

import fs from "fs/promises";
import path from "path";
import {
  AUTO_SAVE_FORMATS,
  Y_MAP_DOCUMENT_META,
  Y_MAP_READ_ONLY,
  Y_MAP_SAVED_AT_VERSION,
} from "../../shared/constants.js";
import type { EditableTier } from "../../shared/editable-tier.js";
import { withInternal } from "../../shared/origins.js";
import { generateNotificationId } from "../../shared/utils.js";
import { stripBom } from "../file-io/line-endings.js";
import { saveMarkdown } from "../file-io/markdown.js";
import { pushNotification } from "../notifications.js";
import { saveSession } from "../session/manager.js";
import { getOrCreateDocument } from "../yjs/provider.js";
import { changedOnDiskSince, flagExternalConflict, readPendingConflict } from "./conflict.js";
import { isDirty } from "./dirty.js";
import { editableTier } from "./editable-tier.js";
import { openScratchpad } from "./open.js";
import { allowEditing, getOpenDocs, isStillOpenAs } from "./registry.js";
import { isReloadInProgress } from "./watcher.js";

const fail = (code: string, message: string) => Object.assign(new Error(message), { code });

export interface MadeEditable {
  how: EditableTier;
  /** The document to edit: the same one, or the new scratchpad. */
  documentId: string;
}

export async function makeEditable(id: string): Promise<MadeEditable> {
  const before = getOpenDocs().get(id);
  if (!before) throw fail("NO_DOCUMENT", "This document is not open.");
  const diskMtime =
    before.source === "file"
      ? await fs.stat(before.filePath).then(
          (s) => s.mtimeMs,
          () => undefined,
        )
      : undefined;

  // Read again after that await; nothing below awaits until the flag is cleared.
  const entry = getOpenDocs().get(id);
  if (!entry) throw fail("NO_DOCUMENT", "This document is not open.");
  if (!entry.readOnly) return { how: "in-place", documentId: id }; // A second click.
  if (isReloadInProgress(id)) {
    throw fail("RELOAD_IN_PROGRESS", "This document is being reloaded. Try again in a moment.");
  }
  const how = editableTier(entry);
  const name = path.basename(entry.filePath);
  if (how === undefined) throw fail("UNSUPPORTED_FORMAT", `Tandem can't edit ${name}.`);

  const doc = getOrCreateDocument(id);
  if (how === "copy") {
    const { documentId } = await openScratchpad(stripBom(saveMarkdown(doc)));
    notify(
      documentId,
      `This scratchpad is an editable copy of ${name}. The original hasn't changed, and its comments stay there.`,
    );
    return { how, documentId };
  }

  // Edits left from before it became read-only were never going to be saved, and the watcher
  // did not guard them. Autosave is about to: the user chooses first, unless already asked.
  if (isDirty(id) && readPendingConflict(doc) === undefined) {
    const savedAt = doc.getMap(Y_MAP_DOCUMENT_META).get(Y_MAP_SAVED_AT_VERSION);
    flagExternalConflict(id, doc, entry.filePath, {
      kind: "unsaved-restore",
      diskChanged: diskMtime !== undefined && changedOnDiskSince(diskMtime, savedAt),
      detectedAt: Date.now(),
    });
  }
  withInternal(doc, () => {
    const meta = doc.getMap(Y_MAP_DOCUMENT_META);
    meta.delete(Y_MAP_READ_ONLY); // Tombstone first, as `writeDocMeta` does.
    meta.set(Y_MAP_READ_ONLY, false);
  });
  allowEditing(id);
  // While the banner waits for an answer nothing is saved, so don't promise it.
  const saves =
    readPendingConflict(doc) !== undefined
      ? ""
      : AUTO_SAVE_FORMATS.has(entry.format)
        ? " Tandem saves your changes to the file as you work."
        : " Save the document to write your changes to the file.";
  notify(id, `You can edit ${name} now.${saves}`);
  // So a restart reopens it editable. Failing that it comes back read-only, which is safe.
  await saveSession(entry.filePath, entry.format, doc, {
    dirty: isDirty(id),
    conflict: readPendingConflict(doc),
    stillOpen: () => isStillOpenAs(id, entry.filePath),
  }).catch((err: unknown) =>
    console.error("[Tandem] makeEditable: could not write the session of %s:", id, err),
  );
  return { how, documentId: id };
}

function notify(documentId: string, message: string): void {
  pushNotification({
    id: generateNotificationId(),
    type: "made-editable",
    severity: "info",
    message,
    documentId,
    dedupKey: `made-editable:${documentId}`,
    timestamp: Date.now(),
  });
}
