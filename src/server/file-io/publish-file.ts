/**
 * Publish a small file whole: write a new temp file, flush it, rename it over
 * the destination.
 *
 * For the writers with nothing else to say about the write (the licence grace
 * record, the chat-answerer setting, the kept-edits list, the bridge copy, the
 * rotated token). `atomicWrite` and the writers of other programs' config keep
 * their own code: retries, an access-list step, a last look at the file, a
 * cross-device fallback and an abort signal do not fit one primitive.
 *
 * The caller names the temp file: the prefixes are contracts that the reaper,
 * the migration filter and the desktop uninstall scrub read. The temp must not
 * exist (`wx`: never through a file or link planted at that name), is created
 * owner-only, and is removed when anything fails after that. A name that was
 * already taken is left as found: it is not this call's file to delete. The new name is not made
 * durable (no directory fsync, as in `atomicWrite`).
 *
 * Imports nothing from `file-io/index.ts`, which would drag the format
 * adapters into the CLI bundle.
 */

// `promises` is imported by name: tests/cli/rotate-token.test.ts mocks that
// export, and `fs.promises` would reach past the mock to the real disk.
import fs, { promises as fsp } from "node:fs";
import {
  FLUSHED_0600_WX,
  tolerateFlushFailure,
  tolerateFlushUnsupported,
  tolerateFlushUnsupportedSync,
} from "./flush-unsupported.js";

export interface PublishOptions {
  /**
   * Publish even when the fsync fails outright, not only when the filesystem
   * cannot fsync: for a write that must land more than it must be durable.
   */
  anyFlushFailure?: boolean;
}

/**
 * The `wx` create found the name taken. The syscall is checked too: on Windows
 * and some network filesystems a rename can also answer EEXIST, and that temp
 * is this call's to remove.
 */
function isNameTaken(err: unknown): boolean {
  const e = err as NodeJS.ErrnoException | undefined;
  return e?.code === "EEXIST" && e.syscall === "open";
}

export async function publishFile(
  temp: string,
  dest: string,
  data: string | Uint8Array,
  opts: PublishOptions = {},
): Promise<void> {
  try {
    const write = fsp.writeFile(temp, data, FLUSHED_0600_WX);
    await (opts.anyFlushFailure ? tolerateFlushFailure(write) : tolerateFlushUnsupported(write));
    await fsp.rename(temp, dest);
  } catch (err) {
    if (!isNameTaken(err)) await fsp.rm(temp, { force: true }).catch(() => {});
    throw err;
  }
}

/** The synchronous form. It never retries: a caller that blocks must not wait on a busy file. */
export function publishFileSync(temp: string, dest: string, data: string | Uint8Array): void {
  try {
    // A Buffer, never a string: with a string and a UTF-8 encoding Node takes a
    // fast path that drops `flush` and never fsyncs.
    const bytes = typeof data === "string" ? Buffer.from(data) : data;
    tolerateFlushUnsupportedSync(() => fs.writeFileSync(temp, bytes, FLUSHED_0600_WX));
    fs.renameSync(temp, dest);
  } catch (err) {
    try {
      if (!isNameTaken(err)) fs.rmSync(temp, { force: true });
    } catch {
      // Best effort: an orphaned temp file is never read as the destination.
    }
    throw err;
  }
}
