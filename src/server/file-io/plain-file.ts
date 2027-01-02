import { type BigIntStats, constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import { isSameFile } from "./same-file.js";
import { screenedRealPathBelow } from "./screened-real-path.js";

/**
 * Opens a file below `folder` that a document names, at its real path. It is
 * opened without following a last link, its path is walked again, and what that
 * names now is compared with it: a link put in its place meanwhile is refused.
 */
export async function withPlainFile<T>(
  real: string,
  folder: string,
  use: (handle: fs.FileHandle, stat: BigIntStats) => Promise<T>,
): Promise<T | { reason: "outside" | "missing" | "unreadable" }> {
  // Neither flag exists on Windows, where the comparison below stands alone.
  const flags =
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(real, flags);
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile()) return { reason: "unreadable" };
    const now = await screenedRealPathBelow(real, folder);
    if (!now || typeof now === "string" || now.real !== real) return { reason: "outside" };
    const named = await fs.lstat(real, { bigint: true });
    if (!isSameFile(named, opened)) return { reason: "outside" };
    return await use(handle, opened);
  } catch (err) {
    return { reason: (err as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable" };
  } finally {
    await handle?.close().catch(() => {});
  }
}
