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
import { getAdapter, type Prepared, readsBytes } from "../file-io/index.js";
import type { ParseLimitReason } from "../file-io/md-parse.js";
import { MAX_DOCUMENT_STATE_BYTES } from "../yjs/provider.js";
import { minimumStateBytes } from "./block-count.js";

type TooLargeReason = "file-size" | "sync-state" | ParseLimitReason;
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
 * Read a backup from Tandem's own backup folder, refused by its size before the
 * read. Not for the `.docx` sidecar beside the document: that one is read by
 * `readDocxSidecarBytes`, which never follows a link and sizes the open handle.
 */
// Safe FS sink (CodeQL js/path-injection): `snapshotPath` is never caller-named.
// It is `docBackupSnapshotPath`'s join of the app-data root, a hash of the open
// document's path and a `path.basename()`-sanitised snapshot name, so it sits
// in the owner-only app-data folder. The document path it hashes was screened
// (UNC and device prefixes refused before any filesystem call) by the open
// path's `resolveAndValidatePath` when the document was opened.
export async function readSnapshotWithinSizeLimit(
  snapshotPath: string,
  documentPath: string,
  binary: boolean,
): Promise<string | Buffer> {
  const { size } = await fs.stat(snapshotPath);
  if (size > MAX_FILE_SIZE) throw fileTooLargeError(path.basename(documentPath));
  return binary ? fs.readFile(snapshotPath) : fs.readFile(snapshotPath, "utf-8");
}

interface TooLargeDetail {
  /** The byte count is a lower bound from the block count, not a measurement. */
  atLeast?: boolean;
  /** The new content fits alone: the document's own history is what pushes it over. */
  history?: boolean;
  extra?: string;
}

/**
 * `session`: an open refused because the saved session holding the file's
 * unsaved edits is over the limit, and those edits could not be kept as a
 * backup (`open-state-cap.ts`). The file itself may be small, so the message
 * names the session and its editing history, never the file's shape.
 */
export function documentTooLargeError(
  fileName: string,
  stateBytes: number,
  action: "open" | "reload" | "session",
  detail: TooLargeDetail = {},
): TooLargeError {
  const size = `${detail.atLeast ? "at least " : ""}${toMb(stateBytes)} MB`;
  const limit = `${toMb(MAX_DOCUMENT_STATE_BYTES)} MB`;
  const reason = detail.atLeast ? "block-count" : "sync-state";
  if (action === "session") {
    return tooLarge(
      `${fileName} was not opened: Tandem's saved session for it holds unsaved edits whose ` +
        `editing history takes ${size} to keep in sync, over Tandem's ${limit} limit, and ` +
        "those edits could not be kept as a backup. The session file is still there, so " +
        "nothing is lost. Free space in Tandem's backup folder and open it again, or remove " +
        "the session file (see Tandem's data locations, sessions/) to open the file as saved.",
      reason,
    );
  }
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
  withInternal(scratch, () => Y.applyUpdate(scratch, Y.encodeStateAsUpdate(doc)));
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
 * Refuse `source` (raw file content) when swapping it into `doc` would put the
 * state over the limit. Run BEFORE anything an action writes first: the
 * unsaved-edits backup and disk snapshot of ADR-057, or a restore's file write.
 * A refusal there leaves nothing behind, where the same refusal at the swap
 * would follow a backup nobody is told about (#2621 review). The swap's own
 * check stays as the backstop: the document can grow during those awaits.
 */
export async function assertSourceFits(
  doc: Y.Doc,
  format: string,
  source: string | Buffer,
  fileName: string,
): Promise<Prepared> {
  // #1310's call site 3 for a restore: the decompressed-size gate before the parse.
  if (format === "docx") await assertDocxWithinSizeLimits(source as Buffer);
  const prepared = await getAdapter(format).parse(source);
  assertReloadFits(doc, prepared, fileName);
  return prepared;
}

/**
 * `assertSourceFits` for the version on disk, which the action has not read
 * yet (the conflict banner's Reload). `filePath` is an open document's own
 * registry path, screened for UNC when it was opened.
 */
// Safe FS sink (CodeQL js/path-injection): `filePath` is never caller-named here.
// It is the open document's registry path (`resolveExternalConflict`'s
// `resolvedFilePath`, the same value master's reload reads), so the stat and read
// are the class of the accepted #1654 register entry, not a new destination.
export async function assertDiskVersionFits(
  doc: Y.Doc,
  filePath: string,
  format: string,
): Promise<{ source: string | Buffer; prepared: Prepared }> {
  const fileName = path.basename(filePath);
  const { size } = await fs.stat(filePath);
  if (size > MAX_FILE_SIZE) throw fileTooLargeError(fileName);
  const source = readsBytes(format)
    ? await fs.readFile(filePath)
    : await fs.readFile(filePath, "utf-8");
  return { source, prepared: await assertSourceFits(doc, format, source, fileName) };
}

/**
 * The checks for a restore, which writes the file BEFORE its reload runs:
 * refusing only in the reload would leave the backup's bytes on disk under the
 * previous content, the split #1310 fixed for `.docx`. The file limit, then
 * (in `assertSourceFits`) that fix's decompressed-size gate and the sync-state
 * limit (#1982). The restore runs this before it keeps anything and again just
 * before its write; its reload then swaps in the content that second check
 * parsed (`reloadFromDisk`'s `checked`), without reading or parsing again, so
 * nothing refuses once the file is written: a second worker parse could
 * (#2610 review: time, memory, a full queue).
 */
export async function assertRestoreFits(
  doc: Y.Doc,
  target: { filePath: string; format: string },
  content: string | Buffer,
): Promise<Prepared> {
  const fileName = path.basename(target.filePath);
  if (Buffer.byteLength(content) > MAX_FILE_SIZE) throw fileTooLargeError(fileName);
  return assertSourceFits(doc, target.format, content, fileName);
}
