/**
 * Annotation anchors across a document-model change.
 *
 * A session written before the current `DOCUMENT_MODEL_REVISION` is dropped and
 * the file is parsed again (`sessionModelIsStale`). The new parse can hold
 * different text: revision 6 keeps the backslashes of a formula the old one
 * swallowed, so everything after it sits further along. The durable envelope's
 * records still carry offsets into the OLD text, and a comment made in the
 * browser has no `textSnapshot` to notice that with, so it would be pinned to
 * the wrong words.
 *
 * The dropped session is the one copy of that old text. It is read here, and the records are moved by the same line diff every
 * content-replacing reload uses (`reload-remap.ts`).
 */

import type * as Y from "yjs";
import type { SessionData } from "../../shared/types.js";
import { decodeSessionToScratchDoc } from "../session/manager.js";
import { captureRemapInput, remapEnvelopeWins } from "./reload-remap.js";

/**
 * `wireAnnotationStore`'s `afterMerge` for an open that dropped `session`, or
 * `undefined` when none was. The session is decoded only once there are records
 * to move. When it cannot be read they keep their stored offsets.
 */
export function moveStaleAnchors(
  doc: Y.Doc,
  session: SessionData | undefined,
  filePath: string,
): ((ids: ReadonlySet<string>) => boolean) | undefined {
  if (!session) return undefined;
  return (ids) => {
    let scratch: Y.Doc | undefined;
    try {
      scratch = decodeSessionToScratchDoc(session);
      const old = captureRemapInput(scratch, filePath);
      // `hunks: null` makes the remap diff the old text against the live document.
      return remapEnvelopeWins(doc, { ...old, newText: "", hunks: null }, ids);
    } catch (err) {
      console.error(
        "[Tandem] Could not read the outdated session's text; comments keep their stored positions:",
        err instanceof Error ? err.message : err,
      );
      return false;
    } finally {
      scratch?.destroy();
    }
  };
}
