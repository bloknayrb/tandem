/**
 * The open paths' half of the sync-state limit (#1982): admit a populated
 * document only if its whole state fits, and leave nothing behind when it does
 * not. The measurement and the messages are `sync-state-cap.ts`'s.
 *
 * Every refusal happens before `openDocumentWhenReady`, so nothing the open
 * would have set up exists yet: no `openDocs` entry or active id, no broadcast,
 * no annotation store or file-sync context, no dirty observer, no file watcher
 * and no autosave (whose session pass walks `openDocs` alone, so a refused
 * document never gets a session file). What does exist is the Y.Doc in the
 * provider map, which `releaseRefused` empties and drops.
 */

import path from "path";
import type * as Y from "yjs";
import {
  keepsUnsavedEditsOnDiscard,
  Y_MAP_AUTHORSHIP,
  Y_MAP_DIRECT_EDITS,
} from "../../shared/constants.js";
import { withFileSync } from "../../shared/origins.js";
import { generateNotificationId } from "../../shared/utils.js";
import { readSessionTextInWorker } from "../file-io/md-parse.js";
import { pushNotification } from "../notifications.js";
import { holdsUnsavedWork, type LoadedSession, loadSessionWithPath } from "../session/manager.js";
import {
  getDocument,
  getOrCreateDocument,
  MAX_DOCUMENT_STATE_BYTES,
  releaseUnservedDocument,
} from "../yjs/provider.js";
import { checkHiddenText } from "./hidden-text-told.js";
import { type KeptBackup, keepUnsavedEdits, unsavedEditsText } from "./keep-unsaved.js";
import { evictPartialDocState, loadContentIntoDoc } from "./populate.js";
import { documentTooLargeError, syncStateBytes } from "./sync-state-cap.js";

/**
 * Evict partial Y.Doc state PLUS the fifth per-document map (#1800).
 *
 * `evictPartialDocState` clears four maps (annotations, replies, awareness,
 * user-awareness) and the fragment — and NOT `Y_MAP_AUTHORSHIP`, which is
 * cleared by NOTHING under `documents/` or `file-io` (the adapters clear
 * only the fragment). Measured: after a len-1 throw and the evict,
 * authorship ghosts survive while every other family reads 0 — turning the
 * open into a success carrying authorship ranges anchored into a dead
 * lineage. So the recovery clears authorship itself, under `withFileSync`
 * matching the eviction two lines earlier (a bare `map.delete` is invisible
 * to both `audit:origins` and the PostToolUse hook, per Critical Rule 2).
 *
 * Do NOT widen the shared `clearDocMaps`: `clearAndReload` and
 * `populateDocFromContent` also call it and their re-import semantics for
 * authorship are a separate decision.
 *
 * No test can discriminate this helper from `withInternal(clearDocMaps)` —
 * both origins skip both observer families — so the helper choice is a
 * review-enforced decision, stated here, not a pinned one. The
 * durable-envelope tests catch "no clear at all"; nothing finer.
 *
 * Used by `open.ts`'s corrupt-restore recovery block, empty-fragment
 * fall-through and fallback-clone failure catch (where `restoreYDoc` succeeded
 * and the authorship map is fully populated from the session, so every entry
 * is a ghost over disk-loaded text — a worse instance than the throwing one),
 * and by the refusals here.
 */
export function evictPartialDocStateAndAuthorship(doc: Y.Doc, id: string): void {
  evictPartialDocState(doc, id);
  withFileSync(doc, () => {
    const authorship = doc.getMap(Y_MAP_AUTHORSHIP);
    authorship.forEach((_, k) => authorship.delete(k));
    // Recorded direct edits describe the content that is being given up too.
    const edits = doc.getMap(Y_MAP_DIRECT_EDITS);
    edits.forEach((_, k) => edits.delete(k));
  });
}

/**
 * Best-effort eviction for paths already giving up on the document's state: a
 * throwing evict leaves nothing left to protect.
 */
export function evictBestEffort(doc: Y.Doc, id: string): void {
  try {
    evictPartialDocStateAndAuthorship(doc, id);
  } catch {
    // Already falling back or refusing; nothing left to protect.
  }
}

/**
 * Empty a refused document and drop it from the provider map, unless a
 * Hocuspocus room holds it (then it stays, emptied, until the room unloads).
 * A document Hocuspocus swapped in during the open's awaits is emptied too.
 */
function releaseRefused(doc: Y.Doc, id: string): void {
  evictBestEffort(doc, id);
  const live = getDocument(id);
  if (live !== undefined && live !== doc) evictBestEffort(live, id);
  releaseUnservedDocument(id);
}

/**
 * Run `populate`, then admit the document only if its state fits. A refusal
 * from `populate` itself (the block-count fast-fail) is cleaned up the same way.
 * For the upload and scratchpad paths, whose id no other open can share.
 */
export async function admitPopulated(
  doc: Y.Doc,
  id: string,
  fileName: string,
  populate: () => Promise<void>,
): Promise<void> {
  try {
    await populate();
    const bytes = syncStateBytes(doc);
    if (bytes > MAX_DOCUMENT_STATE_BYTES) throw documentTooLargeError(fileName, bytes, "open");
  } catch (err) {
    // Any failure: this id is the upload's or scratchpad's own, so nothing
    // else holds it (a PARSE_BUSY scratchpad left one behind, #2610 review).
    releaseRefused(doc, id);
    throw err;
  }
}

/** The part of `open.ts`'s restore result the admission reads. */
export interface AdmittedRestore {
  restored: boolean;
  sessionDirty?: boolean;
  unsavedRestore?: object;
}

export interface AdmitFileInput<R extends AdmittedRestore> {
  doc: Y.Doc;
  id: string;
  resolved: string;
  fileName: string;
  format: string;
  /** Restore the session into the given document, if there is one to restore. */
  restoreInto: (doc: Y.Doc) => Promise<R>;
}

/** A restore with nothing unsaved to protect: no dirty edits, no conflict prompt. */
function isCleanRestore(restore: AdmittedRestore): boolean {
  return restore.restored && restore.sessionDirty !== true && restore.unsavedRestore === undefined;
}

/**
 * Restore the session or load the file into `input.doc`, then admit it only if
 * its state fits. Returns the document to finish the open on, which is a NEW
 * instance when a clean over-limit session was abandoned for the file.
 *
 * A clean session also carries editing history, and the file alone may fit,
 * so an over-limit clean restore falls back to the file instead of locking it
 * out until the 30-day GC (the same fall-through as a stale-model session).
 * The fallback populates a fresh Y.Doc: one already holding the session's
 * structs would keep them as tombstones. A room-held document cannot be
 * replaced, so it is emptied in place and measured with its residue, which can
 * only make the check stricter. A dirty session, or one carrying a conflict,
 * falls back the same way once its edits are kept as a backup
 * (`keepSessionEdits`); when they cannot be, the open is refused and the
 * session file is never deleted.
 */
export async function admitFileContent<R extends AdmittedRestore>(
  input: AdmitFileInput<R>,
): Promise<{ doc: Y.Doc; restore: R }> {
  const { id, resolved, fileName, format } = input;
  let doc = input.doc;
  try {
    let restore = await input.restoreInto(doc);
    if (!restore.restored) await loadContentIntoDoc(doc, format, resolved, id);
    let bytes = syncStateBytes(doc);
    const over = bytes > MAX_DOCUMENT_STATE_BYTES && restore.restored;
    if (
      over &&
      (isCleanRestore(restore) ||
        (await keepSessionEdits(input, () => unsavedEditsText(doc, input.format))))
    ) {
      console.error(
        "[Tandem] Session for %s is over the sync-state limit; re-reading the file",
        fileName,
      );
      releaseRefused(doc, id);
      doc = getOrCreateDocument(id);
      // Only the `restored: false` arm is read past this point.
      restore = { restored: false } as R;
      await loadContentIntoDoc(doc, format, resolved, id);
      bytes = syncStateBytes(doc);
    }
    if (bytes > MAX_DOCUMENT_STATE_BYTES) {
      throw documentTooLargeError(fileName, bytes, restore.restored ? "session" : "open");
    }
    if (restore.restored && format === "pmd") void checkHiddenText(doc, resolved);
    return { doc, restore };
  } catch (err) {
    // Nothing was admitted, whatever refused it: a size limit, a busy parser or a worker
    // that died (#2610 review), as `admitPopulated` does.
    releaseRefused(doc, id);
    throw err;
  }
}

/** Decoded size of a session's `ydocState`, or 0 when it is not a string. */
export function sessionStateBytes(session: LoadedSession["session"]): number {
  return typeof session.ydocState === "string" ? Buffer.byteLength(session.ydocState, "base64") : 0;
}

/**
 * `loadSessionWithPath`, refusing a session whose state is over the limit
 * before it is applied. A clean one is skipped (the file opens instead); so is
 * one holding unsaved work once those edits are kept as a backup, and when they
 * cannot be, the open is refused and the session stays on disk. An over-limit
 * fallback is dropped. A `ydocState` that is not a string is left to the
 * restore's own corrupt-session recovery.
 */
export async function loadSessionWithinStateCap(
  resolved: string,
  fileName: string,
  id: string,
): Promise<LoadedSession | null> {
  const loaded = await loadSessionWithPath(resolved);
  if (!loaded) return null;
  const bytes = sessionStateBytes(loaded.session);
  if (bytes > MAX_DOCUMENT_STATE_BYTES) {
    const { ydocState, format } = loaded.session;
    if (
      holdsUnsavedWork(loaded.session) &&
      !(await keepSessionEdits({ id, resolved, format }, () =>
        // Not here: decoding a state this large can take more memory than the server has.
        readSessionTextInWorker(ydocState, format, {}, { blocksRestore: true }),
      ))
    ) {
      throw documentTooLargeError(fileName, bytes, "session");
    }
    console.error(
      "[Tandem] Session for %s is over the sync-state limit; re-reading the file",
      fileName,
    );
    return null;
  }
  if (loaded.fallback && sessionStateBytes(loaded.fallback.session) > MAX_DOCUMENT_STATE_BYTES) {
    return { session: loaded.session, path: loaded.path };
  }
  return loaded;
}

interface KeepTarget {
  id: string;
  resolved: string;
  format: string;
}

/**
 * Keep the unsaved edits of a session over the limit as an ADR-057 `unsaved`
 * backup, so the file opens as saved on disk instead (#2621 review). Without
 * this, a dirty session whose editing history grew over the limit refused
 * every open of its file, however small, until the 30-day GC removed it. What
 * is kept is the text the session holds, serialized as the next autosave would
 * write it; what is dropped is the history that put it over the limit.
 *
 * Kept as the user's own (`actor: "user"`), never recorded as unseen: the
 * kept-edits banner says Claude discarded them, and nothing Claude did here
 * did. The notice says what happened instead, and its View opens the Version
 * history, where the edits are one Restore away (a restore of the text alone
 * fits, since the history is what was over).
 *
 * Returns false when they cannot be kept: a format Tandem does not save, edits
 * that will not serialize, or a failed or capped backup write. The caller then
 * refuses the open, and the session file stays where it is. Throws `PARSE_BUSY`
 * when the read had to give way (boot restore's budget, a shutdown).
 */
async function keepSessionEdits(
  target: KeepTarget,
  read: () => string | null | Promise<string>,
): Promise<boolean> {
  if (!keepsUnsavedEditsOnDiscard({ format: target.format, source: "file" })) return false;
  try {
    const text = await read();
    if (text === null) return false;
    const kept = await keepUnsavedEdits(target.resolved, text, undefined, undefined, "user");
    if (kept) notifySessionEditsKept(target, kept);
    return true;
  } catch (err) {
    // Not a refusal of this session: nothing was read yet, and a later try can.
    if ((err as { code?: unknown } | null)?.code === "PARSE_BUSY") throw err;
    console.error(
      "[Tandem] Could not keep the over-limit session's edits for %s:",
      path.basename(target.resolved),
      err,
    );
    return false;
  }
}

function notifySessionEditsKept(target: KeepTarget, kept: KeptBackup): void {
  const name = path.basename(target.resolved);
  pushNotification({
    id: generateNotificationId(),
    type: "unsaved-edits-kept",
    severity: "warning",
    message:
      `${name} opened as saved on disk. Its unsaved edits were too large to restore with ` +
      "their editing history, so they were kept as a backup, which you can restore.",
    documentId: target.id,
    backupName: kept.name,
    dedupKey: `unsaved-edits-kept:${target.id}:${kept.name}`,
    timestamp: Date.now(),
  });
}
