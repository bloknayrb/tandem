/**
 * The pictures a Markdown document names, read from its folder for a copy of
 * the document that carries them (`pmd-new-file.ts`).
 *
 * The document may be a stranger's, and what it names goes into a file the
 * user will share. So a picture is read only from the document's own folder or
 * one below it, never through a link that leads out, never from a hidden
 * folder, and nothing at all when the document sits in the home folder or a
 * drive's root. An address is judged as text before any filesystem call, and
 * links are walked by `screenedRealPath`: on Windows, opening or `stat`ing a
 * planted link to a share leaks the user's password hash (#1417).
 *
 * Nothing here is logged: the addresses are the user's.
 */
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { PictureReason } from "../../shared/pmd/copy.js";
import { validateRenameFilename } from "./filename-safety.js";
import { isHiddenName, readAddress } from "./note-names.js";
import { pathBelow } from "./path-below.js";
import { withPlainFile } from "./plain-file.js";
import { MAX_IMAGES, MAX_TOTAL_PIXELS } from "./pmd/assets.js";
import type { CopyPicture } from "./pmd/new-file/write.js";
import { cleanPicture } from "./pmd/picture-bytes.js";
import { readUpTo } from "./regular-file.js";
import { isSameFile } from "./same-file.js";
import { screenedRealPath } from "./screened-real-path.js";
import { expandShortNames } from "./short-names.js";

/** For all of a document's pictures. A file kept in the cloud is downloaded by reading it. */
const TIME_LIMIT_MS = 20_000;

/** Addresses looked up, found or not: far more than fit, and few enough to list. */
const MAX_LOOKED_UP = 5 * MAX_IMAGES;

export interface PictureRequest {
  /** The document's own path. */
  filePath: string;
  urls: readonly string[];
  /** Room for all the pictures together, as base64. */
  maxChars: number;
  signal: AbortSignal;
  timeLimitMs?: number;
}

/**
 * A picture read, with the file it came from: its path below the document's
 * folder, links resolved and `/` between names. An address can be written to
 * look like another one, so this is what the user is shown. (On a disk without
 * case, its capitals are the address's.)
 */
export type ReadPicture = CopyPicture & { file?: string };

/** Each address answered, in order; the rest are left out once `signal` aborts. */
export async function readDocumentPictures(request: PictureRequest): Promise<ReadPicture[]> {
  const { urls, signal, timeLimitMs = TIME_LIMIT_MS } = request;
  const folder = pictureFolder(path.dirname(request.filePath));
  if (!folder) return leavePictures(urls, "folder");
  const late = AbortSignal.any([signal, AbortSignal.timeout(timeLimitMs)]);
  // A read that hangs is left behind.
  const outOfTime = new Promise<Answer>((resolve) => {
    late.addEventListener("abort", () => resolve({ reason: "time" }), { once: true });
  });
  const budget = { left: MAX_IMAGES, chars: request.maxChars, pixels: MAX_TOTAL_PIXELS };
  const out: ReadPicture[] = [];
  for (const [i, url] of urls.entries()) {
    // Looking up a name is synchronous, and one that isn't there needs no
    // read: without this pause a long list would hold the server and the timer.
    await nextTurn();
    if (signal.aborted) break;
    if (i >= MAX_LOOKED_UP) out.push({ url, reason: "too-many" });
    else if (late.aborted) out.push({ url, reason: "time" });
    else out.push({ url, ...(await Promise.race([readOne(folder, url, budget), outOfTime])) });
  }
  return out;
}

/**
 * No picture read, for a `reason` that is the document's. One whose address
 * would be left out in any folder says that instead, or the user would move
 * the document for nothing.
 */
export function leavePictures(
  urls: readonly string[],
  reason: "off" | "folder" | "no-folder",
): { url: string; reason: PictureReason }[] {
  return urls.map((url) => {
    const place = reason === "off" ? null : picturePlace(url);
    return { url, reason: place && "reason" in place ? place.reason : reason };
  });
}

type Answer =
  | { type: "image/png" | "image/jpeg"; base64: string; file: string }
  | { reason: PictureReason };

interface Budget {
  left: number;
  chars: number;
  pixels: number;
}

async function readOne(folder: string, url: string, budget: Budget): Promise<Answer> {
  const place = picturePlace(url);
  if ("reason" in place) return place;
  if (budget.left === 0) return { reason: "too-many" };
  const real = screenedRealPath(path.join(folder, ...place.names));
  if (!real) return { reason: "missing" };
  // A short name (`GIT~1`) could stand for a hidden folder's.
  const { path: long, failed } = expandShortNames(real);
  if (failed || !isVisiblyBelow(folder, long)) return { reason: "outside" };
  const bytes = await readPlainFile(real, folder, budget.chars);
  if (!Buffer.isBuffer(bytes)) return bytes;
  const picture = cleanPicture(bytes);
  if ("reason" in picture) return picture;
  const base64 = picture.bytes.toString("base64");
  if (base64.length > budget.chars || picture.pixels > budget.pixels) {
    return { reason: "too-large" };
  }
  budget.left--;
  budget.chars -= base64.length;
  budget.pixels -= picture.pixels;
  const file = path.relative(folder, long).split(path.sep).join("/");
  return { type: picture.type, base64, file };
}

/** The file's bytes, if `real` is still the plain file the walk found. */
function readPlainFile(
  real: string,
  folder: string,
  maxBytes: number,
): Promise<Buffer | { reason: PictureReason }> {
  return withPlainFile(real, folder, async (handle, { size }) =>
    size > BigInt(maxBytes) ? { reason: "too-large" } : readUpTo(handle, Number(size)),
  );
}

/**
 * The document's folder with its links resolved, or null where no picture may
 * be taken from: the home folder, any folder that holds it, and a drive's root.
 */
export function pictureFolder(dir: string, home = homedir()): string | null {
  const real = screenedRealPath(dir);
  if (!real || path.parse(real).root === real) return null;
  const realHome = screenedRealPath(home);
  // A home folder that can't be found could be this one.
  return !realHome || holds(real, realHome) ? null : real;
}

/**
 * Whether `folder` is `p` or a folder above it. By the folders themselves and
 * not only their names: one folder can be written with other capitals or, on
 * Windows, by a short name.
 */
function holds(folder: string, p: string): boolean {
  if (pathBelow(folder, p) !== null) return true;
  try {
    const stat = lstatSync(folder, { bigint: true });
    // Some network drives number every folder 0.
    if (stat.ino === 0n) return false;
    for (let at = p; ; at = path.dirname(at)) {
      if (isSameFile(lstatSync(at, { bigint: true }), stat)) return true;
      if (path.dirname(at) === at) return false;
    }
  } catch {
    return true;
  }
}

/** Whether `p` is a file below `folder`, with no hidden folder or file on the way. */
function isVisiblyBelow(folder: string, p: string): boolean {
  const down = pathBelow(folder, p);
  return !!down && !down.split(path.sep).some(isHiddenName);
}

/**
 * The names to follow from the document's folder to the picture `url` names,
 * or why there are none. Text alone, and the same answer on every platform.
 */
export function picturePlace(url: string): { names: string[] } | { reason: PictureReason } {
  const place = readAddress(url);
  if ("reason" in place) return { reason: place.reason === "missing" ? "missing" : "outside" };
  if (!place.names.every((n) => validateRenameFilename(n).ok)) return { reason: "missing" };
  // Only what is in the document's own folder or below it goes along.
  return place.start === "/" || place.up > 0 ? { reason: "outside" } : { names: place.names };
}
