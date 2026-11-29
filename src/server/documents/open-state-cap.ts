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

import type * as Y from "yjs";
import { Y_MAP_AUTHORSHIP } from "../../shared/constants.js";
import { withFileSync } from "../../shared/origins.js";
import { type LoadedSession, loadSessionWithPath, narrowConflict } from "../session/manager.js";
import {
  getDocument,
  getOrCreateDocument,
  MAX_DOCUMENT_STATE_BYTES,
  releaseUnservedDocument,
} from "../yjs/provider.js";
import { evictPartialDocState, loadContentIntoDoc } from "./populate.js";
import { documentTooLargeError, isTooLargeError, syncStateBytes } from "./sync-state-cap.js";

const KEPT_SESSION = "Its unsaved edits are still in Tandem's saved session for this file.";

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
    if (isTooLargeError(err)) releaseRefused(doc, id);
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
 * only make the check stricter. A dirty session, or one carrying a conflict, is
 * refused and its session file is never deleted.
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
    if (bytes > MAX_DOCUMENT_STATE_BYTES && isCleanRestore(restore)) {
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
      const extra = restore.restored ? KEPT_SESSION : undefined;
      throw documentTooLargeError(fileName, bytes, "open", { extra });
    }
    return { doc, restore };
  } catch (err) {
    if (isTooLargeError(err)) releaseRefused(doc, id);
    throw err;
  }
}

/** Decoded size of a session's `ydocState`, or 0 when it is not a string. */
function sessionStateBytes(session: LoadedSession["session"]): number {
  return typeof session.ydocState === "string" ? Buffer.byteLength(session.ydocState, "base64") : 0;
}

function holdsUnsavedWork(session: LoadedSession["session"]): boolean {
  return session.dirty === true || narrowConflict(session.conflict) !== undefined;
}

/**
 * `loadSessionWithPath`, refusing a session whose state is over the limit
 * before it is applied. A clean one is skipped (the file opens instead); one
 * holding unsaved work refuses the open and stays on disk. An over-limit
 * fallback is dropped. A `ydocState` that is not a string is left to the
 * restore's own corrupt-session recovery.
 */
export async function loadSessionWithinStateCap(
  resolved: string,
  fileName: string,
): Promise<LoadedSession | null> {
  const loaded = await loadSessionWithPath(resolved);
  if (!loaded) return null;
  const bytes = sessionStateBytes(loaded.session);
  if (bytes > MAX_DOCUMENT_STATE_BYTES) {
    if (holdsUnsavedWork(loaded.session)) {
      throw documentTooLargeError(fileName, bytes, "open", { extra: KEPT_SESSION });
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
