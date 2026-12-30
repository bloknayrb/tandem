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
import { type BigIntStats, constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { PictureReason } from "../../shared/pmd/copy.js";
import { validateRenameFilename } from "./filename-safety.js";
import { MAX_IMAGES, MAX_TOTAL_PIXELS } from "./pmd/assets.js";
import type { CopyPicture } from "./pmd/new-file/write.js";
import { cleanPicture } from "./pmd/picture-bytes.js";
import { screenedRealPath } from "./screened-real-path.js";

/** For all of a document's pictures. A file kept in the cloud is downloaded by reading it. */
const TIME_LIMIT_MS = 20_000;

export interface PictureRequest {
  /** The document's own path. */
  filePath: string;
  urls: readonly string[];
  /** Room for all the pictures together, as base64. */
  maxChars: number;
  signal: AbortSignal;
  timeLimitMs?: number;
}

/** Each address answered, in order; the rest are left out once `signal` aborts. */
export async function readDocumentPictures(request: PictureRequest): Promise<CopyPicture[]> {
  const { urls, signal, timeLimitMs = TIME_LIMIT_MS } = request;
  const folder = pictureFolder(path.dirname(request.filePath));
  if (!folder) return urls.map((url) => ({ url, reason: "folder" }));
  const late = AbortSignal.any([signal, AbortSignal.timeout(timeLimitMs)]);
  const budget = { left: MAX_IMAGES, chars: request.maxChars, pixels: MAX_TOTAL_PIXELS };
  const out: CopyPicture[] = [];
  for (const url of urls) {
    if (signal.aborted) break;
    out.push({ url, ...(await orLate(() => readOne(folder, url, budget), late)) });
  }
  return out;
}

type Answer = { type: "image/png" | "image/jpeg"; base64: string } | { reason: PictureReason };

/** `read`'s answer, or "time" once `late` fires; a read that hangs is left behind. */
async function orLate(read: () => Promise<Answer>, late: AbortSignal): Promise<Answer> {
  const time: Answer = { reason: "time" };
  if (late.aborted) return time;
  let onLate = () => {};
  const fired = new Promise<Answer>((resolve) => {
    onLate = () => resolve(time);
    late.addEventListener("abort", onLate, { once: true });
  });
  try {
    return await Promise.race([read(), fired]);
  } finally {
    late.removeEventListener("abort", onLate);
  }
}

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
  if (!isInside(folder, real)) return { reason: "outside" };
  const bytes = await readPlainFile(real, budget.chars);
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
  return { type: picture.type, base64 };
}

/**
 * The file's bytes, if `real` is still the plain file the walk found: opened
 * without following a last link, and compared with what the path names now, so
 * a link put in its place meanwhile is refused.
 */
async function readPlainFile(
  real: string,
  maxBytes: number,
): Promise<Buffer | { reason: PictureReason }> {
  // Neither flag exists on Windows, where the comparison below stands alone.
  const flags =
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(real, flags);
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile()) return { reason: "unreadable" };
    if (screenedRealPath(real) !== real) return { reason: "outside" };
    const named = await fs.lstat(real, { bigint: true });
    if (!isSameFile(named, opened)) return { reason: "outside" };
    if (opened.size > BigInt(maxBytes)) return { reason: "too-large" };
    const bytes = Buffer.alloc(Number(opened.size));
    let n = 0;
    while (n < bytes.length) {
      const { bytesRead } = await handle.read(bytes, n, bytes.length - n, n);
      if (bytesRead === 0) break;
      n += bytesRead;
    }
    return bytes.subarray(0, n);
  } catch (err) {
    return { reason: (err as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable" };
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** The device by its low half: Windows can answer the two calls with a short and a long serial. */
const isSameFile = (a: BigIntStats, b: BigIntStats) =>
  a.ino === b.ino && BigInt.asUintN(32, a.dev) === BigInt.asUintN(32, b.dev);

/**
 * The document's folder with its links resolved, or null where no picture may
 * be taken from: the home folder, any folder that holds it, and a drive's root.
 */
export function pictureFolder(dir: string, home = homedir()): string | null {
  const real = screenedRealPath(dir);
  if (!real || path.parse(real).root === real) return null;
  const realHome = screenedRealPath(home);
  if (realHome && (realHome === real || isInside(real, realHome, { hidden: true }))) return null;
  return real;
}

/** Whether `p` is below `folder`, with no hidden folder or file on the way unless `hidden`. */
function isInside(folder: string, p: string, { hidden = false } = {}): boolean {
  const down = path.relative(folder, p);
  if (down === "" || path.isAbsolute(down)) return false;
  const names = down.split(path.sep);
  return names[0] !== ".." && (hidden || !names.some((n) => n.startsWith(".")));
}

/**
 * The names to follow from the document's folder to the picture `url` names,
 * or why there are none. Text alone, and the same answer on every platform.
 */
export function picturePlace(url: string): { names: string[] } | { reason: PictureReason } {
  const address = url.split(/[?#]/, 1)[0];
  // An encoded separator or control character would be one only after the checks.
  if (/%(?:2f|5c|[01][0-9a-f]|7f)/i.test(address)) return { reason: "outside" };
  const decoded = decode(address);
  // A `:` is a drive letter, another scheme, or a second stream of a Windows file.
  if (/^[\\/]|:/.test(decoded)) return { reason: "outside" };
  const names = decoded.split(/[\\/]/).filter((n) => n !== "" && n !== ".");
  if (names.some((n) => n.startsWith("."))) return { reason: "outside" };
  if (names.length === 0 || names.some((n) => !validateRenameFilename(n).ok)) {
    return { reason: "missing" };
  }
  return { names };
}

/** Percent-decoded once, or as it stands when it isn't percent-encoded text. */
function decode(address: string): string {
  try {
    return decodeURIComponent(address);
  } catch {
    return address;
  }
}
