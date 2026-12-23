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
 *
 * Not covered: a closed file with a formula inside a footnote or a link
 * definition that the older version stored with extra backslashes. Those are
 * held as re-written source, which this reading writes as today's save does, so
 * the hashes differ and the comments keep their stored positions.
 */

import { readFile } from "node:fs/promises";
import path from "node:path";
import * as Y from "yjs";
import { DOLLAR_REFERENCE, scanMath } from "../../shared/math/scan.js";
import { withInternal } from "../../shared/origins.js";
import type { SessionData } from "../../shared/types.js";
import { contentHash, docHash } from "../annotations/doc-hash.js";
import { getAnnotationsDir } from "../annotations/store.js";
import { stripBom, toLf } from "../file-io/line-endings.js";
import { loadMarkdownTree } from "../file-io/markdown.js";
import { parseMarkdownTree } from "../file-io/md-parse.js";
import { extractText } from "../mcp/document-model.js";
import { decodeSessionToScratchDoc } from "../session/manager.js";
import { captureRemapInput, remapEnvelopeWins } from "./reload-remap.js";

/** What `wireAnnotationStore` needs to place comments that were stored against older text. */
export interface StaleAnchors {
  afterMerge: (ids: ReadonlySet<string>) => boolean;
  /** The older text's content hash, for a file that was also renamed. */
  olderHash?: () => Promise<string | undefined>;
}

/** An older text, as `reload-remap.ts` takes it. */
type OldText = ReturnType<typeof captureRemapInput>;

const reason = (err: unknown): unknown => (err instanceof Error ? err.message : err);

/** Read what the remap needs from a scratch document, and free it. */
function capture(scratch: Y.Doc, filePath: string): OldText {
  try {
    return captureRemapInput(scratch, filePath);
  } finally {
    try {
      scratch.destroy();
    } catch (err) {
      console.error("[Tandem] Could not free the outdated text:", reason(err));
    }
  }
}

/**
 * For an open that read the file again, or `undefined` when the stored positions
 * already fit. A dropped session is decoded only once there are records to move.
 * When the old text cannot be read the records keep their stored offsets.
 */
export async function moveStaleAnchors(
  doc: Y.Doc,
  { restored, staleSession }: { restored: boolean; staleSession?: SessionData },
  filePath: string,
  format: string,
): Promise<StaleAnchors | undefined> {
  if (restored) return undefined;
  const move = (ids: ReadonlySet<string>, readOld: () => OldText | undefined): boolean => {
    try {
      const old = readOld();
      // `hunks: null` makes the remap diff the old text against the live document.
      return old !== undefined && remapEnvelopeWins(doc, { ...old, newText: "", hunks: null }, ids);
    } catch (err) {
      console.error(
        "[Tandem] Could not read the outdated text; comments keep their stored positions:",
        reason(err),
      );
      return false;
    }
  };
  if (staleSession) {
    const decode = () => capture(decodeSessionToScratchDoc(staleSession), filePath);
    return { afterMerge: (ids) => move(ids, decode) };
  }
  if (format !== "md") return undefined;

  // Read at most once: now if this file's stored comments were placed in other
  // text, or when a renamed file's are looked for.
  let reading: Promise<OldText | undefined> | undefined;
  let old: OldText | undefined;
  const olderHash = async (): Promise<string | undefined> => {
    old = await (reading ??= readBeforeMath(filePath));
    return old && contentHash(old.oldText);
  };
  const stored = await storedContentHash(filePath);
  if (stored) {
    if (stored === contentHash(extractText(doc))) return undefined;
    if ((await olderHash()) !== stored) return undefined;
  }
  return { afterMerge: (ids) => move(ids, () => old), olderHash };
}

/**
 * The text the file's stored comments were placed in, by hash, or `undefined`
 * when it has none. A plain look at the file: `store.load()` would move a
 * damaged one aside, which is for the merge to do.
 */
async function storedContentHash(filePath: string): Promise<string | undefined> {
  try {
    const raw = await readFile(
      path.join(getAnnotationsDir(), `${docHash(filePath)}.json`),
      "utf-8",
    );
    if (raw.includes('"annotations":[]')) return undefined;
    return /"contentHash":"([a-f0-9]+)"/.exec(raw)?.[1];
  } catch {
    return undefined;
  }
}

// Safe FS sink (CodeQL js/path-injection): `filePath` is the path `openValidated`
// screened (`resolveAndValidatePath`: UNC, extension, size) and has just read to
// open this document, so the read below reaches nothing the open did not.
/** The file as versions before revision 6 read it, or `undefined` when it holds no math. */
async function readBeforeMath(filePath: string): Promise<OldText | undefined> {
  try {
    const source = await readFile(filePath, "utf-8");
    const text = stripBom(toLf(source));
    // An escaped dollar can read differently too, so those count.
    const mayDiffer = /\$\$|\\\$/.test(text) || DOLLAR_REFERENCE.test(text);
    if (!mayDiffer && scanMath(text).length === 0) return undefined;
    const tree = await parseMarkdownTree(text, { math: false });
    const scratch = new Y.Doc();
    withInternal(scratch, () => loadMarkdownTree(scratch, source, tree));
    return capture(scratch, filePath);
  } catch (err) {
    console.error(
      "[Tandem] Could not check stored comments against the older reading of the file:",
      reason(err),
    );
    return undefined;
  }
}
