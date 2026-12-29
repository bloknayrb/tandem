import * as crypto from "node:crypto";
import fs from "node:fs/promises";
import { flushCopiedFile } from "../file-io/flush-copy.js";
import { tolerateFlushUnsupported } from "../file-io/flush-unsupported.js";
import { withoutAnchorText } from "./anchor-text.js";
import { withOpenRetry } from "./write-retry.js";

/**
 * Copy a partially-readable envelope to `<file>.partial.<8 hex of sha256(raw)>`
 * (#1791(a)). Returns the copy's path — including when an identical copy
 * already exists — or `null` when nothing was preserved. Every destructive
 * sweeper refuses the `.partial.` shape, so the copy outlives the envelope, and
 * it is made without the document's text (`withoutAnchorText`).
 */
export async function preservePartialEnvelope(file: string, raw: string): Promise<string | null> {
  const digest = crypto.createHash("sha256").update(raw, "utf-8").digest("hex").slice(0, 8);
  const partialPath = `${file}.partial.${digest}`;
  const kept = withoutAnchorText(raw);
  const copy = () =>
    kept
      ? tolerateFlushUnsupported(
          fs.writeFile(partialPath, JSON.stringify(kept), {
            flag: "wx",
            mode: 0o600,
            flush: true,
          }),
        )
      : fs.copyFile(file, partialPath, fs.constants.COPYFILE_EXCL);
  const isThere = (err: unknown) => (err as NodeJS.ErrnoException).code === "EEXIST";
  try {
    // Something can hold the file for a moment, as for the read before this (#2623).
    await withOpenRetry(async () => {
      try {
        await copy();
      } catch (err) {
        // A copy that stopped partway must not stay: the next try's EEXIST, or the
        // next run's, would report it as preserved.
        if (!isThere(err)) await fs.rm(partialPath, { force: true }).catch(() => {});
        throw err;
      }
    });
  } catch (copyErr) {
    if (!isThere(copyErr)) {
      console.error(
        `[ANNOTATION-STORE] Failed to preserve partially-readable file ${file}: ${(copyErr as Error).message}`,
      );
      return null;
    }
    return partialPath;
  }
  // The only copy of the unreadable entries once a later snapshot replaces the
  // envelope. A copy that could not be flushed is whole unless the power goes
  // right now, and is better than none, so a failed flush keeps it.
  await flushCopiedFile(partialPath).catch((flushErr: Error) => {
    console.error(
      `[ANNOTATION-STORE] Could not flush the preserved copy ${partialPath}: ${flushErr.message}`,
    );
  });
  return partialPath;
}
