import fs from "node:fs";
import fsp from "node:fs/promises";
import { MAX_FILE_SIZE } from "../../shared/constants.js";

/**
 * The bytes at a path, or null when it holds no regular file within the size
 * cap: a FIFO, or a symlink to a device, must neither hang the reader nor fill
 * the heap. Rejects as `open` does when nothing can be opened there.
 */
export async function readRegularFile(filePath: string): Promise<Buffer | null> {
  // Non-blocking, so opening a FIFO returns at once and the check below
  // refuses it, instead of open() waiting for a writer. (Windows has no such
  // flag and no FIFO at a file path.)
  const handle = await fsp.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const st = await handle.stat();
    return st.isFile() && st.size <= MAX_FILE_SIZE ? await handle.readFile() : null;
  } finally {
    await handle.close();
  }
}
