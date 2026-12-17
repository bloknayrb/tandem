/**
 * The `.pmd` branch of `saveDocumentToDisk` (`document-service.ts`), moved here
 * so that file stays under its size ceiling. The merge and write themselves
 * are `documents/pmd-save.ts`.
 */

import type * as Y from "yjs";
import { markCleanIfUnchanged, type snapshotDirtyVersion } from "../documents/dirty.js";
import { PmdSaveRefusal, savePmdToDisk } from "../documents/pmd-save.js";
import type { OpenDoc } from "../documents/registry.js";
import {
  EXTERNAL_CONFLICT_SKIP_REASON,
  type SaveResult,
  SaveVerificationError,
} from "./save-result.js";

/** A refusal whose message is content-free by construction, so it is surfaced verbatim. */
export function contentFreeRefusal(err: unknown): SaveVerificationError | PmdSaveRefusal | null {
  return err instanceof SaveVerificationError || err instanceof PmdSaveRefusal ? err : null;
}

/**
 * The `.pmd` branch of `saveDocumentToDisk`: a result to return now (skipped, or
 * saved with nothing to write), or the notices of a write to finish as usual.
 */
export async function savePmdBranch(
  id: string,
  doc: Y.Doc,
  docState: OpenDoc,
  rawConflict: unknown,
  dirtySnapshot: ReturnType<typeof snapshotDirtyVersion>,
): Promise<{ done: SaveResult } | { notices?: string[] }> {
  const r = await savePmdToDisk({ id, doc, docState, rawConflict });
  if (r.kind === "skipped") {
    const conflict = r.skipCode === "EXTERNAL_CONFLICT";
    const reason = conflict ? EXTERNAL_CONFLICT_SKIP_REASON : "File modified externally";
    return { done: { status: "skipped", reason, skipCode: r.skipCode } };
  }
  const notices = r.notices.length > 0 ? r.notices : undefined;
  if (r.kind === "unchanged") {
    // Nothing written: the file already holds this text, so neither the
    // saved-at stamp nor a pending conflict is touched.
    markCleanIfUnchanged(id, dirtySnapshot);
    return { done: { status: "saved", pmdNotices: notices } };
  }
  return { notices };
}
