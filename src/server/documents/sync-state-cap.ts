/**
 * Keeping every admitted document's whole Yjs state within one inbound sync
 * frame (#1982).
 *
 * The invariant, for every document in `openDocs`:
 * `Y.encodeStateAsUpdate(doc).byteLength <= MAX_DOCUMENT_STATE_BYTES`, checked
 * when a document is admitted (every open path, `open-state-cap.ts`) and when
 * its content is replaced (every reload path, here). Why the state and not the
 * file size, and the headroom up to `MAX_SYNC_PAYLOAD_BYTES`, are on those
 * constants in `yjs/provider.ts`.
 *
 * A reload is measured BEFORE its swap, on a scratch clone of the live
 * document with the new content applied the same way the swap will apply it.
 * Yjs cannot un-apply a transaction, and the swap is broadcast as it lands, so
 * measuring afterwards could only detect the problem once the old content was
 * gone. The clone matters: a reload leaves the replaced elements behind as
 * tombstones, so the post-swap state is the new content plus the document's
 * history, not the new content alone.
 *
 * Nothing here touches the document registry or `document-service.ts`, so
 * `populate.ts` can import it. Every refusal reuses `FILE_TOO_LARGE`
 * (HTTP 413; `FORMAT_ERROR` on `tandem_open`) and names its cause on `reason`,
 * which is for logs and tests and never reaches the wire.
 */

import fs from "fs/promises";
import path from "path";
import * as Y from "yjs";
import { MAX_FILE_SIZE, Y_MAP_AWARENESS, Y_MAP_USER_AWARENESS } from "../../shared/constants.js";
import { withInternal } from "../../shared/origins.js";
import { assertDocxWithinSizeLimits } from "../file-io/docx-size-gate.js";
import { getAdapter, type Prepared } from "../file-io/index.js";
import { MAX_DOCUMENT_STATE_BYTES } from "../yjs/provider.js";
import { minimumStateBytes } from "./block-count.js";

type TooLargeReason = "file-size" | "block-count" | "sync-state";
type TooLargeError = Error & { code: "FILE_TOO_LARGE"; reason: TooLargeReason };

const MiB = 1024 * 1024;

function toMb(bytes: number): string {
  return (bytes / MiB).toFixed(1);
}

function tooLarge(message: string, reason: TooLargeReason): TooLargeError {
  return Object.assign(new Error(message), { code: "FILE_TOO_LARGE" as const, reason });
}

export function isTooLargeError(err: unknown): err is TooLargeError {
  return (err as { code?: unknown } | null)?.code === "FILE_TOO_LARGE";
}

/** Over `MAX_FILE_SIZE` on disk or in an upload. */
export function fileTooLargeError(fileName?: string): TooLargeError {
  const limit = `${MAX_FILE_SIZE / MiB} MB`;
  return fileName === undefined
    ? tooLarge(`File exceeds the ${limit} limit.`, "file-size")
    : tooLarge(
        `The new version of ${fileName} is over Tandem's ${limit} file limit. ` +
          "The document still shows the previous version.",
        "file-size",
      );
}

/**
 * Refuse a reload's source (the document's file, or a backup of it) by its
 * size on disk, before it is read. The message names `documentPath`'s base name.
 */
export async function assertFileWithinSizeLimit(
  sourcePath: string,
  documentPath: string,
): Promise<void> {
  const { size } = await fs.stat(sourcePath);
  if (size > MAX_FILE_SIZE) throw fileTooLargeError(path.basename(documentPath));
}

interface TooLargeDetail {
  /** The byte count is a lower bound from the block count, not a measurement. */
  atLeast?: boolean;
  /** The new content fits alone: the document's own history is what pushes it over. */
  history?: boolean;
  extra?: string;
}

export function documentTooLargeError(
  fileName: string,
  stateBytes: number,
  action: "open" | "reload",
  detail: TooLargeDetail = {},
): TooLargeError {
  const size = `${detail.atLeast ? "at least " : ""}${toMb(stateBytes)} MB`;
  const limit = `${toMb(MAX_DOCUMENT_STATE_BYTES)} MB`;
  const reason = detail.atLeast ? "block-count" : "sync-state";
  const parts =
    action === "open"
      ? [
          `${fileName} is too large to open: it would take ${size} to keep in sync, over Tandem's ${limit} limit.`,
          "Files made of very many short lines, list items or table cells take far more room than their size on disk.",
          "Split it into smaller files.",
        ]
      : [
          `The new version of ${fileName} is too large to load (${size} to keep in sync, over the ${limit} limit).`,
          "The document still shows the previous version.",
        ];
  if (detail.history) {
    parts.push("Most of that is this document's editing history: close it and open it again.");
  }
  if (detail.extra) parts.push(detail.extra);
  return tooLarge(parts.join(" "), reason);
}

export function syncStateBytes(doc: Y.Doc): number {
  return Y.encodeStateAsUpdate(doc).byteLength;
}

/**
 * Refuse before populating when even the cheapest possible block puts the
 * state over the limit (`block-count.ts`). Content that passes may still be
 * refused once measured.
 */
export function assertPreparedFits(
  prepared: Prepared,
  fileName: string,
  action: "open" | "reload",
): void {
  const minimum = minimumStateBytes(prepared);
  if (minimum > MAX_DOCUMENT_STATE_BYTES) {
    throw documentTooLargeError(fileName, minimum, action, { atLeast: true });
  }
}

/** Apply `prepared` to `scratch` the way every reload's swap does, and measure it. */
function measureApplied(scratch: Y.Doc, prepared: Prepared, fileName: string): number {
  try {
    withInternal(scratch, () => {
      for (const key of [Y_MAP_AWARENESS, Y_MAP_USER_AWARENESS]) {
        const map = scratch.getMap(key);
        map.forEach((_, k) => map.delete(k));
      }
      getAdapter(prepared.format).apply(scratch, prepared, { fileName });
    });
    return syncStateBytes(scratch);
  } finally {
    scratch.destroy();
  }
}

/**
 * The state `doc` would hold once a reload swapped `prepared` in: a clone with
 * the same client id (so the new structs continue its clock, as the swap's
 * will), the swap's clears and apply, measured. Synchronous, so the caller can
 * place it with no await before the swap it predicts.
 */
function predictReloadStateBytes(doc: Y.Doc, prepared: Prepared, fileName: string): number {
  const scratch = new Y.Doc({ gc: doc.gc });
  Y.applyUpdate(scratch, Y.encodeStateAsUpdate(doc));
  // After the apply: Yjs re-rolls the id of a doc that receives its own
  // client's structs as a remote update.
  scratch.clientID = doc.clientID;
  return measureApplied(scratch, prepared, fileName);
}

/**
 * Refuse a reload whose post-swap state would be over the limit. Call with no
 * await between it and the swap transaction.
 */
export function assertReloadFits(doc: Y.Doc, prepared: Prepared, fileName: string): void {
  assertPreparedFits(prepared, fileName, "reload");
  const predicted = predictReloadStateBytes(doc, prepared, fileName);
  if (predicted <= MAX_DOCUMENT_STATE_BYTES) return;
  // Only on a refusal: is it the content, or the history the content lands on?
  const alone = measureApplied(new Y.Doc(), prepared, fileName);
  throw documentTooLargeError(fileName, predicted, "reload", {
    history: alone <= MAX_DOCUMENT_STATE_BYTES,
  });
}

/**
 * The pre-write checks for a restore, which writes the file BEFORE its reload
 * runs: refusing only in the reload would leave the backup's bytes on disk
 * under the previous content, the split #1310 fixed for `.docx`. That fix's
 * decompressed-size gate runs first (#1310's call site 3), then the file limit
 * and the sync-state limit (#1982). The reload checks again; the document can
 * grow between the two.
 */
export async function assertRestoreFits(
  doc: Y.Doc,
  target: { filePath: string; format: string },
  content: string | Buffer,
): Promise<void> {
  if (target.format === "docx") await assertDocxWithinSizeLimits(content as Buffer);
  const fileName = path.basename(target.filePath);
  if (Buffer.byteLength(content) > MAX_FILE_SIZE) throw fileTooLargeError(fileName);
  assertReloadFits(doc, await getAdapter(target.format).parse(content), fileName);
}
