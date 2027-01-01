/**
 * Restoring a `.pmd` from a backup: the body only, and never a write to the
 * file.
 *
 * Every other restore writes the backup's bytes over the file and reloads
 * (`replace-content.ts`). For a `.pmd` that would replace the file's other
 * sections (styles, assets, comments, signature) with an old copy's, or, for
 * an unsaved-edits backup (standard Markdown, `backupText`), with nothing at
 * all. So a `.pmd` restore swaps the backup's body into the open document,
 * through the same transaction as a file-watcher reload (`swapContent`:
 * annotation remap, generation bump, awareness clear), and leaves it dirty.
 * The file changes only when the user presses Save, which merges the body
 * into the file as it is on disk.
 *
 * One thing of the other sections comes along: the form's answers. A save takes
 * an answer out of the file with its field, and points at Version history, so
 * the field must not come back from there without it. The version's answers are
 * kept (`pmd-kept-answers.ts`) for the next save to put in, each only where the
 * file has no answer to that field: the file's own answer stays.
 *
 * Two backup kinds reach here: a disk snapshot (a whole `.pmd`) and an
 * unsaved-edits backup (Markdown, which `pmd/backup.ts` has the `.pmd` reader
 * take, or its boxes would come back as text). Both are parsed in the worker.
 */

import path from "node:path";
import type * as Y from "yjs";
import { MAX_FILE_SIZE } from "../../shared/constants.js";
import { acknowledgeKeptEdits } from "../file-io/doc-backup.js";
import type { Prepared } from "../file-io/index.js";
import { backupAsPmdInWorker } from "../file-io/md-parse.js";
import { rulesOf } from "../file-io/pmd/backup.js";
import { looksLikePmd } from "../file-io/pmd/container.js";
import { answersIn, type FormAnswer } from "../file-io/pmd/form-answers.js";
import { decodePmd } from "../file-io/pmd-adapter.js";
import { resolveAppDataDir } from "../platform.js";
import { noteOlderForms } from "../session/older-cells-owed.js";
import { getOrCreateDocument } from "../yjs/provider.js";
import { notifyDetached } from "./detached-notice.js";
import { settle } from "./just-opened.js";
import {
  captureAtSwap,
  type KeepActor,
  type KeptBackup,
  keepUnsavedEdits,
  keptAfterSwap,
  reportKeptBackupOnFailure,
  unsavedEditsOf,
} from "./keep-unsaved.js";
import { keepThroughRestore } from "./pmd-kept-answers.js";
import { getOpenDocs, type OpenDoc } from "./registry.js";
import { assertReloadFits, assertSourceFits, fileTooLargeError } from "./sync-state-cap.js";
import { acquireReloadGuard, releaseReloadGuard, swapContent } from "./watcher.js";

export async function replacePmdBody(
  id: string,
  existing: OpenDoc,
  content: string | Buffer,
  /** `ReplaceOptions`'s fields this reads (a type import would close a cycle). */
  opts: { keepUnsavedEdits: boolean; actor: KeepActor; protect?: string; acknowledge?: string },
): Promise<{ diskKept: boolean; unsavedEditsKept?: KeptBackup; formAnswers?: boolean }> {
  const { actor, protect } = opts;
  const fileName = path.basename(existing.filePath);
  if (Buffer.byteLength(content) > MAX_FILE_SIZE) throw fileTooLargeError(fileName);
  const text = decodePmd(content);
  const doc = getOrCreateDocument(id);
  // A whole `.pmd` (a disk snapshot) or Markdown (an unsaved-edits backup), read as one too.
  // A file has sections; a copy from before this can start with a typed `%PMD-0.1`.
  const whole = looksLikePmd(text) && text.includes("\n%PMD:");
  const source = whole ? text : await backupAsPmdInWorker(text);
  const prepared = await assertSourceFits(doc, "pmd", source, fileName);
  const answers = whole ? answersIn(text) : undefined;
  const done = { diskKept: false, formAnswers: answers !== undefined && answers.length > 0 };

  const editsBefore = opts.keepUnsavedEdits ? unsavedEditsOf(id, doc, existing) : null;
  const keptBefore =
    editsBefore === null
      ? undefined
      : await keepUnsavedEdits(existing.filePath, editsBefore, text, protect, actor);
  const swap = opts.keepUnsavedEdits ? captureAtSwap(id, existing) : undefined;

  try {
    swapBody(
      id,
      existing,
      doc,
      { prepared, answers, rules: rulesOf(text) },
      { atSwap: swap?.capture },
    );
  } catch (err) {
    // The edits were already kept: a failed restore says where (ADR-057).
    throw reportKeptBackupOnFailure(err, id, existing.filePath, "restore", keptBefore, { actor });
  }
  if (opts.acknowledge !== undefined) {
    await acknowledgeKeptEdits(existing.filePath, resolveAppDataDir(), [opts.acknowledge]).catch(
      (err: unknown) => console.error("[Restore] could not mark a backup as seen:", err),
    );
  }
  if (!opts.keepUnsavedEdits) return done;
  const unsavedEditsKept = await keptAfterSwap(existing.filePath, swap, editsBefore, keptBefore, {
    incoming: text,
    protect,
    actor,
  });
  return unsavedEditsKept ? { ...done, unsavedEditsKept } : done;
}

/**
 * Swap the backup in as the document's body, under the reload guard, if the
 * document is still the one the restore began on.
 */
function swapBody(
  id: string,
  existing: OpenDoc,
  doc: Y.Doc,
  backup: { prepared: Prepared; answers: FormAnswer[] | undefined; rules?: number },
  swapOpts: Parameters<typeof swapContent>[4],
): void {
  const fileName = path.basename(existing.filePath);
  if (getOpenDocs().get(id) !== existing || getOrCreateDocument(id) !== doc) {
    throw Object.assign(new Error("Document was closed while it was being restored."), {
      code: "NO_DOCUMENT",
    });
  }
  if (!acquireReloadGuard(id)) {
    throw Object.assign(new Error("A reload is already in progress for this document."), {
      code: "RELOAD_IN_PROGRESS",
    });
  }
  try {
    // `assertSourceFits` measured against this document before the awaits;
    // edits typed since land in the headroom under the frame cap, as for a
    // restore's reload. No `rebaseline`: the file is untouched, so the body
    // is now unsaved work and the document stays dirty.
    assertReloadFits(doc, backup.prepared, fileName);
    const remap = keepThroughRestore(doc, backup.answers, () =>
      swapContent(id, doc, existing.filePath, backup.prepared, swapOpts),
    );
    // An unsaved-edits backup has in it as text what was text in the document. One
    // that doesn't say by which version's rules that was is from an older version.
    if (!backup.answers) noteOlderForms(doc, backup.rules);
    notifyDetached(id, doc, remap);
  } finally {
    settle(existing.filePath);
    releaseReloadGuard(id);
  }
}
