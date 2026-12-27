import * as crypto from "node:crypto";
import fs from "node:fs/promises";
import { flushCopiedFile } from "../file-io/flush-copy.js";

/**
 * Copy a partially-readable envelope to `<file>.partial.<8 hex of sha256(raw)>`
 * (#1791(a)). Returns the copy's path — including when an identical copy
 * already exists — or `null` when nothing was preserved. Every destructive
 * sweeper refuses the `.partial.` shape, so the copy outlives the envelope.
 */
export async function preservePartialEnvelope(file: string, raw: string): Promise<string | null> {
  const digest = crypto.createHash("sha256").update(raw, "utf-8").digest("hex").slice(0, 8);
  const partialPath = `${file}.partial.${digest}`;
  try {
    await fs.copyFile(file, partialPath, fs.constants.COPYFILE_EXCL);
    try {
      // The only copy of the unreadable entries once a later snapshot replaces
      // the envelope.
      await flushCopiedFile(partialPath);
    } catch (flushErr) {
      // A torn copy must not stay: the next run's EEXIST would report it as
      // preserved.
      await fs.rm(partialPath, { force: true }).catch(() => {});
      throw flushErr;
    }
  } catch (copyErr) {
    if ((copyErr as NodeJS.ErrnoException).code !== "EEXIST") {
      console.error(
        `[ANNOTATION-STORE] Failed to preserve partially-readable file ${file}: ${(copyErr as Error).message}`,
      );
      return null;
    }
  }
  return partialPath;
}
