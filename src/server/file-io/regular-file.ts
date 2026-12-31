import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import { MAX_FILE_SIZE } from "../../shared/constants.js";

/**
 * Reading a file at a path that may no longer hold one: a FIFO, a symlink to a
 * device or a huge file must neither hang the reader nor fill the heap.
 */

/** The whole file through the open handle, sized from its stat. */
export async function readAll(
  handle: fs.FileHandle,
  stat: { mtimeMs: number; size: number },
): Promise<{ bytes: Buffer; stat: { mtimeMs: number; size: number } }> {
  const bytes = Buffer.alloc(stat.size);
  let n = 0;
  // One read may return short (network filesystems, interrupted reads).
  while (n < bytes.length) {
    const r = await handle.read(bytes, n, bytes.length - n, n);
    if (r.bytesRead === 0) break;
    n += r.bytesRead;
  }
  // Short: the file shrank after the stat. Answer what was read, but never cache it.
  const key = n < bytes.length ? { mtimeMs: Number.NaN, size: -1 } : stat;
  return { bytes: bytes.subarray(0, n), stat: key };
}

/** `hit`'s answer for the opened file's stat, else its bytes read within the cap. */
export async function readWithin<T>(
  filePath: string,
  hit: (stat: { mtimeMs: number; size: number }) => T | null,
): Promise<T | { bytes: Buffer; stat: { mtimeMs: number; size: number } } | "too-large"> {
  // O_NONBLOCK is undefined on Windows, where FIFOs at a path do not arise.
  const handle = await fs.open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw Object.assign(new Error("not a file"), { code: "ENOTREG" });
    const cached = hit(stat);
    if (cached) return cached;
    if (stat.size > MAX_FILE_SIZE) return "too-large";
    return await readAll(handle, stat);
  } finally {
    await handle.close();
  }
}

/**
 * The bytes at a path, or null when it holds no regular file within the cap.
 * One that shrank under every try is being written, and half of it is no
 * answer: "changing", which is not a judgement on what the file is.
 */
export async function readRegularFile(filePath: string): Promise<Buffer | null | "changing"> {
  try {
    for (let tries = 0; tries < 3; tries++) {
      const read = await readWithin<never>(filePath, () => null);
      if (read === "too-large") return null;
      if (!Number.isNaN(read.stat.mtimeMs)) return read.bytes;
    }
    return "changing";
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOTREG") return null;
    throw err;
  }
}
