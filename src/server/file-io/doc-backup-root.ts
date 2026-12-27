import path from "node:path";
import { type AclRepairOutcome, applyPrivateDirAcl, hardenPrivateDir } from "./private-dir.js";

/** Directory name (under appDataDir) for pre-overwrite document snapshots. */
const DOC_BACKUP_DIR_NAME = "doc-backups";

/** Resolve the doc-backups root under `appDataDir` (injectable for tests). */
export function docBackupsRoot(appDataDir: string): string {
  return path.join(appDataDir, DOC_BACKUP_DIR_NAME);
}

/**
 * Create the doc-backups root, restrict an existing one to its owner on POSIX
 * (#2266 — a root created by an older build sits at the umask default), and
 * apply its restrictive Windows DACL, the DACL at most once per server run.
 *
 * Best-effort by design: snapshots hold user document content (prose, not
 * tokens), so unlike `integrations/backup.ts` an ACL failure keeps the backup
 * — an existing backup beats no backup. `setRestrictiveAcl` spawns
 * icacls/whoami, hence the once-per-run latch rather than once-per-path.
 *
 * `inheritable` is load-bearing, not cosmetic: the ACL lands on the ROOT while
 * snapshots are written into per-path SUBDIRs, and the default grant strips
 * those subdirs to an EMPTY, deny-everyone DACL (#1299 — full mechanism in
 * `setRestrictiveAcl`'s docblock). It bit the first path snapshotted per
 * install, which on a fresh install is always the auto-opened `welcome.md`.
 * The inheritable grant also REPAIRS subdirs already poisoned by the old
 * behaviour — re-running icacls propagates the new ACE down to them. Both
 * halves live in `private-dir.ts`, shared with the session and annotation
 * stores.
 */
export async function ensureBackupRootHardened(root: string): Promise<void> {
  await hardenPrivateDir(root);
  await ensureBackupRootAcl(root);
}

/**
 * Boot-time half of {@link ensureBackupRootHardened} (#2871). The first save of a
 * run waits for the DACL before it writes the user's file, and on Windows that is
 * `whoami`, `icacls` and a cold PowerShell: 3 to 5 s on a slow PC. The first save
 * is often the one at closing, which has 5 s in all. Run at start, un-awaited, so
 * that save finds it done. Every start pays for it, in the background, because
 * nothing says early enough whether a save will come. Windows only: elsewhere
 * there is nothing slow to do, and no reason to create the root before a backup
 * exists. Never rejects.
 */
export async function prepareDocBackupRoot(appDataDir: string): Promise<void> {
  if (process.platform !== "win32") return;
  try {
    await ensureBackupRootHardened(docBackupsRoot(appDataDir));
  } catch (err) {
    // Only the mkdir gets here, and the first save tries it again. A failed DACL
    // is logged by `applyPrivateDirAcl` and not retried in this run.
    console.error("[DocBackup] Could not prepare the backup folder at start:", err);
  }
}

/**
 * Apply the backup root's restrictive Windows DACL, at most once per run, and
 * wait for it to settle. Does NOT create the root — callers that need it created
 * use `ensureBackupRootHardened`; the sweep deliberately must not create a root
 * that does not exist.
 *
 * Never rejects, and latches on ATTEMPT rather than on success (see
 * `applyPrivateDirAcl`). The sweep needs all four outcomes for its log line:
 * `repaired` vs `already-repaired` stops every poisoned subdir after the first
 * from claiming its own repair, and `repair-failed` stops us reporting a repair
 * at all when `icacls` is itself what is broken.
 */
export function ensureBackupRootAcl(root: string): Promise<AclRepairOutcome> {
  return applyPrivateDirAcl(root, { logLabel: "[DocBackup] Restrictive ACL on backup root" });
}
