/** The annotation file of the name a document is being renamed from. */
import type * as Y from "yjs";
import { docHash } from "./doc-hash.js";
import { createStore } from "./store.js";
import { mergeEnvelopeForward } from "./sync.js";

export interface OldEnvelope {
  /** The file's `threadAnswersTrusted` mark. */
  marked: boolean;
  /** Last step of the rename: delete the file, unless it holds rows that were not taken over. */
  remove(): Promise<void>;
}

/**
 * Take over the rows only the old file holds (#1040 × #1041 regression).
 *
 * A durable annotation that is NEWER in the file than in the live map (e.g. a
 * note flushed at rev 2, then diverged to rev 1 by a `withInternal` write the
 * durable-sync observer skipped) would be DROPPED by the rename's snapshot,
 * which reads only the live doc. So the file's records are folded into the doc
 * first (file wins by rev). When the live doc has them all this changes nothing.
 *
 * Never throws: the rename on disk is done by now, and must not answer "error".
 * A file that can't be read or merged now, though it could when the document was
 * opened, then stays where it is, with the only copy of what it holds.
 *
 * Safe FS sink (CodeQL js/path-injection): `oldPath` is the registry's
 * server-managed `docState.filePath`, and the file is found under
 * `docHash(oldPath)`, a fixed-length hash with no path component. An alert here
 * is a false positive (dismiss per issue #1042).
 */
export async function foldOldEnvelope(
  doc: Y.Doc,
  oldPath: string,
  newHash: string,
): Promise<OldEnvelope> {
  const store = createStore(docHash(oldPath), { filePath: oldPath });
  let marked = false;
  try {
    const file = await store.load();
    marked = file.meta.threadAnswersTrusted === true;
    mergeEnvelopeForward(doc, file, newHash);
    return { marked, remove: () => store.clear() };
  } catch (err) {
    console.error("[Rename] kept the old annotation file of %s, not taken over:", oldPath, err);
    return { marked, remove: async () => store.cancelPendingWrite() };
  }
}
