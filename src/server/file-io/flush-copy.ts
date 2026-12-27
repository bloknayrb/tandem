import fs from "node:fs/promises";
import { flushHandle } from "./flush-unsupported.js";

/**
 * fsync a file `copyFile` just made, before anything treats the copy as whole.
 *
 * `copyFile` takes no flush option, so its callers are the only writers that
 * reopen. Windows can only flush through a writable handle, and a copy keeps
 * its source's read-only attribute, and a scanner or indexer can hold a new
 * file for a moment: there, a refused OPEN leaves the copy unflushed rather
 * than failing the caller. A failed fsync still throws.
 */
export async function flushCopiedFile(file: string): Promise<void> {
  const win = process.platform === "win32";
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(file, win ? "r+" : "r");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (win && (code === "EPERM" || code === "EACCES" || code === "EBUSY")) return;
    throw err;
  }
  try {
    await flushHandle(handle);
  } finally {
    await handle.close();
  }
}
