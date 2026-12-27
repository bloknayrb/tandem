import { randomBytes } from "node:crypto";
import { chmod, mkdir, open, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { flushHandle } from "../file-io/flush-unsupported.js";
import { resolveAppDataDir } from "../platform.js";
import { setRestrictiveAcl } from "./acl-win.js";
import {
  backupDir,
  commitReservedBackup,
  discardReservedBackup,
  pruneOldBackups,
  type ReservedBackup,
  reserveBackup,
  withTransientRenameRetry,
} from "./backup.js";

/**
 * Replace another program's config file as a whole: backup, owner-only temp
 * file, a last look, rename. Shared by the OpenCode and Codex writers, which do
 * their own path checks first; this one checks nothing about where it writes.
 */
export interface ReplaceClientConfigOptions {
  /** The bytes being replaced, kept as the backup. Absent for a new file. */
  before: Buffer | undefined;
  backupPrefix: string;
  appDataDir?: string;
  /** Throws if the file is no longer what the edit was made from. The program
   * that owns it writes it too: this narrows that race, it does not close it. */
  assertUnchanged: () => void;
  /** Create the folder if it isn't there (default). */
  createDir?: boolean;
}

/** Returns the backup's path, when there was something to back up. */
export async function replaceClientConfig(
  configPath: string,
  next: Buffer,
  opts: ReplaceClientConfigOptions,
): Promise<string | undefined> {
  const dir = path.dirname(configPath);
  if (opts.createDir !== false) await mkdir(dir, { recursive: true, mode: 0o700 });

  let reserved: ReservedBackup | undefined;
  let bDir: string | undefined;
  if (opts.before !== undefined) {
    bDir = backupDir(opts.appDataDir ?? resolveAppDataDir());
    await mkdir(bDir, { recursive: true, mode: 0o700 });
    reserved = await reserveBackup(bDir, opts.backupPrefix);
  }

  let backupPath: string | undefined;
  const tmpPath = path.join(
    dir,
    `.${path.basename(configPath)}.tandem-${randomBytes(8).toString("hex")}.tmp`,
  );
  try {
    const fh = await open(tmpPath, "wx", 0o600);
    try {
      await fh.writeFile(next);
      await flushHandle(fh);
    } finally {
      await fh.close();
    }
    if (process.platform === "win32") {
      await setRestrictiveAcl(tmpPath);
    } else {
      await chmod(tmpPath, 0o600);
    }
    if (reserved && opts.before !== undefined) {
      backupPath = await commitReservedBackup(reserved, opts.before);
      reserved = undefined;
    }
    opts.assertUnchanged();
    // A refused rename can mean the owner has the file open to write it.
    await withTransientRenameRetry(() => rename(tmpPath, configPath), {
      beforeRetry: async () => opts.assertUnchanged(),
    });
  } catch (err) {
    // The original is untouched, so a backup of it would only push out an older one.
    if (reserved) await discardReservedBackup(reserved);
    if (backupPath) await unlink(backupPath).catch(() => {});
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
  if (bDir && backupPath) await pruneAfterWrite(bDir, opts.backupPrefix, backupPath);
  return backupPath;
}

/** Cap the backups once the write has landed. Failing to is not a failed write. */
async function pruneAfterWrite(dir: string, prefix: string, justWritten: string): Promise<void> {
  try {
    await pruneOldBackups(dir, prefix, ".json", undefined, path.basename(justWritten));
  } catch {
    // Over the cap until the next write.
  }
}
