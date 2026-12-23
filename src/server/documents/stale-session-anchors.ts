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
 * The old text comes from the dropped session. A file that was closed at the
 * upgrade has none, so there it is read from the file as the older version did,
 * and used only if it is the very text the envelope was written against. The
 * records are then moved by the same line diff every content-replacing reload
 * uses (`reload-remap.ts`).
 */

import { readFile } from "node:fs/promises";
import * as Y from "yjs";
import type { SessionData } from "../../shared/types.js";
import { contentHash, docHash } from "../annotations/doc-hash.js";
import { createStore } from "../annotations/store.js";
import { stripBom, toLf } from "../file-io/line-endings.js";
import { loadMarkdownTree } from "../file-io/markdown.js";
import { parseMarkdownTree } from "../file-io/md-parse.js";
import { extractText } from "../mcp/document-model.js";
import { decodeSessionToScratchDoc } from "../session/manager.js";
import { captureRemapInput, remapEnvelopeWins } from "./reload-remap.js";

type AfterMerge = (ids: ReadonlySet<string>) => boolean;

const reason = (err: unknown): unknown => (err instanceof Error ? err.message : err);

function destroyScratch(scratch: Y.Doc | undefined): void {
  try {
    scratch?.destroy();
  } catch (err) {
    console.error("[Tandem] Could not free the outdated text:", reason(err));
  }
}

/**
 * `wireAnnotationStore`'s `afterMerge` for an open that read the file again, or
 * `undefined` when the stored positions already fit. A dropped session is
 * decoded only once there are records to move. When the old text cannot be read
 * the records keep their stored offsets.
 */
export async function moveStaleAnchors(
  doc: Y.Doc,
  { restored, staleSession }: { restored: boolean; staleSession?: SessionData },
  filePath: string,
  format: string,
): Promise<AfterMerge | undefined> {
  if (restored) return undefined;
  const readOld = staleSession
    ? () => decodeSessionToScratchDoc(staleSession)
    : await readBeforeMath(doc, filePath, format);
  if (!readOld) return undefined;
  return (ids) => {
    let scratch: Y.Doc | undefined;
    try {
      scratch = readOld();
      const old = captureRemapInput(scratch, filePath);
      // `hunks: null` makes the remap diff the old text against the live document.
      return remapEnvelopeWins(doc, { ...old, newText: "", hunks: null }, ids);
    } catch (err) {
      console.error(
        "[Tandem] Could not read the outdated text; comments keep their stored positions:",
        reason(err),
      );
      return false;
    } finally {
      destroyScratch(scratch);
    }
  };
}

// Safe FS sink (CodeQL js/path-injection): `filePath` is the path `openValidated`
// screened (`resolveAndValidatePath`: UNC, extension, size) and has just read to
// open this document, so the read below reaches nothing the open did not.
/** The file as versions before revision 6 read it, if the stored comments were placed in that text. */
async function readBeforeMath(
  doc: Y.Doc,
  filePath: string,
  format: string,
): Promise<(() => Y.Doc) | undefined> {
  if (format !== "md") return undefined;
  try {
    const text = extractText(doc);
    if (!text.includes("$")) return undefined;
    const { annotations, meta } = await createStore(docHash(filePath), { filePath }).load();
    if (annotations.length === 0 || !meta.contentHash || meta.contentHash === contentHash(text)) {
      return undefined;
    }
    const source = await readFile(filePath, "utf-8");
    const tree = await parseMarkdownTree(stripBom(toLf(source)), { math: false });
    const read = (): Y.Doc => {
      const scratch = new Y.Doc();
      loadMarkdownTree(scratch, source, tree);
      return scratch;
    };
    const old = read();
    const placedHere = contentHash(extractText(old)) === meta.contentHash;
    destroyScratch(old);
    return placedHere ? read : undefined;
  } catch (err) {
    console.error(
      "[Tandem] Could not check stored comments against the older reading of the file:",
      reason(err),
    );
    return undefined;
  }
}
