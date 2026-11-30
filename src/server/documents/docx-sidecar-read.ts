/**
 * Reading the `.docx` sidecar backup (`<name>.backup.docx`, beside the document)
 * for a restore, without following a link planted at its path. Split out of
 * `reload-family.ts`, its one caller.
 */

import fs from "fs/promises";
import path from "path";
import { MAX_FILE_SIZE } from "../../shared/constants.js";
import { fileTooLargeError } from "./sync-state-cap.js";

/**
 * Read the `{name}.backup.docx` sidecar, refusing anything that is not a plain
 * regular file Tandem could have written.
 *
 * Open the sidecar WITHOUT following symlinks, and read from that handle. The
 * check and the read are then the same syscall, which is what makes this safe
 * rather than merely checked. A plain `fs.readFile` here — the shape the
 * snapshot branch can use, because snapshots live in a directory only Tandem
 * writes — re-opens the vulnerability this block exists to close.
 *
 * `access` — what this used to do — follows links, so a link planted here read
 * as a present backup, `copyFile` read THROUGH it, and the size check compared
 * the link's target against the file it had just written from that same
 * target: identical by construction, so it verified. The user's document was
 * silently replaced by an attacker-chosen file and the tool reported
 * "Restored ... from backup."
 *
 * An `lstat`-then-`copyFile` pair fixes the steady state and leaves the race: a
 * link planted between the two is still followed. Opening with O_NOFOLLOW
 * closes that, because there is no window between deciding and reading.
 *
 * **A symlink is not the only thing that can sit at that path, and refusing
 * only symlinks is not enough.** The sidecar name is beside the user's
 * document, so the same local process that can plant a link there can plant a
 * FIFO — and `open(O_RDONLY)` on a FIFO *blocks until a writer appears*, which
 * is not an error and never returns. Each such call parks one libuv threadpool
 * thread; four park the whole pool and every other file operation in the
 * process stops. So the open carries **O_NONBLOCK** (a no-op for regular
 * files, and what makes a FIFO open return immediately instead of hanging) and
 * the handle is **fstat**ed for `isFile()` before a byte is read. That check
 * covers a directory (which would otherwise surface as a bare unmapped EISDIR
 * from the read) and every device node in one predicate.
 *
 * `fstat` on the OPEN HANDLE, never a second `stat` of the path: the handle is
 * the thing about to be read, so there is no window for a swap between the
 * verdict and the read. The sibling LIST path (`docxSidecarEntry` in
 * `mcp/docx-apply.ts`) can use a plain `lstat` because it only decides whether
 * to *name* the file.
 */
// Safe FS sink (CodeQL js/path-injection): `backupPath` is never caller-named.
// It is either the open document's own registry path with a fixed
// `.backup.docx` suffix (`docxSidecarBackupPath`) or `docBackupSnapshotPath`'s
// join of the app-data root, the path hash and a `path.basename()`-sanitized
// snapshot name — CodeQL traces the document path back to `tandem_open` and
// reports the read here as the same class as the accepted #1654 register entry.
export async function readDocxSidecarBytes(
  backupPath: string,
  documentPath: string,
): Promise<Buffer> {
  const refusal = (clause: string, code: string) =>
    Object.assign(
      new Error(`${path.basename(backupPath)} ${clause} Refusing to restore through it.`),
      { code },
    );
  const symlinkRefusal = () =>
    refusal("is a symbolic link, not a backup Tandem wrote.", "BACKUP_SYMLINK");
  // O_NOFOLLOW is POSIX-only; on Windows the constant is undefined and `open`
  // has no equivalent flag, so there the leaf check falls back to `lstat` below
  // and the race remains. Creating a symlink on Windows needs a privilege that
  // is not granted by default, which is the reason this is an acceptable
  // asymmetry rather than a silent gap — but it IS an asymmetry, so it is
  // written down.
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  // O_NONBLOCK is what keeps a planted FIFO from parking this call — and the
  // libuv thread running it — forever. It is defined on POSIX only and has no
  // effect on a regular file, so it costs nothing on the healthy path.
  const nonBlock = fs.constants.O_NONBLOCK ?? 0;
  let handle: Awaited<ReturnType<typeof fs.open>>;
  try {
    handle = await fs.open(backupPath, fs.constants.O_RDONLY | noFollow | nonBlock);
  } catch (err) {
    // O_NOFOLLOW turns "it is a symlink" into ELOOP at open time. That is the
    // refusal, not an error — report it as one the caller can act on rather
    // than as a Tandem fault.
    if ((err as NodeJS.ErrnoException).code === "ELOOP") throw symlinkRefusal();
    throw err;
  }
  try {
    if (noFollow === 0 && (await fs.lstat(backupPath)).isSymbolicLink()) throw symlinkRefusal();
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw refusal(
        "is not a regular file — Tandem's sidecar is a plain file, and a FIFO or " +
          "directory at that path is not one it wrote.",
        "BACKUP_NOT_A_FILE",
      );
    }
    // #1982: sized on the open handle, never by a `stat` of the path, which
    // would follow the link the open above refuses (#2621 review).
    if (stat.size > MAX_FILE_SIZE) throw fileTooLargeError(path.basename(documentPath));
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}
