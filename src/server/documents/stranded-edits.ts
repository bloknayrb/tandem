/**
 * Unsaved edits of a document that can no longer be reopened (#2619).
 *
 * A session file can hold edits that were never saved, while the file they
 * belong to has grown past `MAX_FILE_SIZE`, or been deleted. Its document then
 * fails to open on every boot, and with no document there is no Version
 * history to look in. So the edits are copied into a backup, the user is told
 * where that copy is, and the session file is left alone: if the file becomes
 * openable again, the ordinary restore brings the edits back.
 *
 * In the background, one at a time, with the reading in a worker: a session
 * that size can need gigabytes (`readSessionTextInWorker`).
 *
 * The user is told once. `cleanupSessions` keeps an expired session until 30
 * days after that, so nothing is deleted unannounced. A copy that failed for a
 * reason that can pass (a full disk, a busy machine) does not count as told:
 * the next boot tries again, and until one works the session is kept.
 */

import { homedir } from "os";
import path from "path";
import {
  keepsUnsavedEditsOnDiscard,
  MAX_FILE_SIZE,
  SESSION_MAX_AGE,
} from "../../shared/constants.js";
import { redactUserPaths } from "../../shared/redact-user-paths.js";
import type { TandemNotification } from "../../shared/types.js";
import { generateNotificationId } from "../../shared/utils.js";
import { isStoreReadOnly } from "../annotations/store.js";
import { docBackupSnapshotPath } from "../file-io/doc-backup.js";
import { readSessionTextInWorker } from "../file-io/md-parse.js";
import { docIdFromPath } from "../mcp/document-model.js";
import { ownWindowSubscriberCount, pushNotification } from "../notifications.js";
import { resolveAppDataDir } from "../platform.js";
import {
  deleteSession,
  holdsUnsavedWork,
  loadSessionWithPath,
  mtimeOf,
  sessionNamesNewestFirst,
} from "../session/manager.js";
import { markToldOfStrandedEdits, wasToldOfStrandedEdits } from "../session/session-sweep.js";
import { isShuttingDown } from "../shutdown-state.js";
import {
  addStartupNotice,
  onStartupNoticeDelivered,
  removeStartupNotice,
} from "../startup-notices.js";
import { backupFailedError, keepUnsavedEdits } from "./keep-unsaved.js";
import { pathsEqual } from "./paths-equal.js";
import { getOpenDocs } from "./registry.js";
import { isTooLargeError } from "./sync-state-cap.js";

const KEPT_DAYS = SESSION_MAX_AGE / (24 * 60 * 60 * 1000);

let tail: Promise<void> = Promise.resolve();
const queued = new Set<string>();

/**
 * Rescue the unsaved edits, if any, in the session of a file that failed to
 * open with `openError`. Returns at once and never throws.
 */
export function rescueStrandedEdits(filePath: string, openError: unknown): void {
  if (queued.has(filePath)) return;
  queued.add(filePath);
  tail = tail
    .then(() => rescue(filePath, openError))
    .catch((err) => console.error("[StrandedEdits] rescue failed for %s:", filePath, err))
    .finally(() => queued.delete(filePath));
}

/** Tests only: resolves once every queued rescue has ended. */
export function strandedRescuesSettled(): Promise<void> {
  return tail;
}

async function rescue(filePath: string, openError: unknown): Promise<void> {
  if (isShuttingDown() || isStoreReadOnly() || isOpen(filePath)) return;
  const loaded = await loadSessionWithPath(filePath);
  if (loaded === null || !holdsUnsavedWork(loaded.session)) return;
  if (await wasToldOfStrandedEdits(loaded.path)) return;
  const heldSince = await mtimeOf(loaded.path);

  const copy = await copyEdits(filePath, loaded.session.ydocState, loaded.session.format);
  // Opened while the copy was being made: its edits are in the editor.
  if (isShuttingDown() || isOpen(filePath)) return;
  tell(strandedNotice(filePath, openError, copy), async () => {
    if (copy !== "retry") await markToldOfStrandedEdits(filePath, loaded.path, heldSince);
  });
}

/**
 * A new file stands where a deleted one did. A session of that one would be
 * restored over it, so it is dropped, once any unsaved edits in it are kept as
 * a backup, which the new file's Version history then offers. A session can be
 * in two files (its name's older form), and both go, so both are looked in.
 * Throws, with the session left as it was, when they can't be kept or the
 * session can't be read.
 */
export async function setAsideSession(filePath: string): Promise<void> {
  const loaded = await loadSessionWithPath(filePath);
  // The older first, so the newer is the newest backup.
  const sessions = [loaded?.fallback?.session, loaded?.session];
  for (const session of sessions) {
    if (!session || !holdsUnsavedWork(session)) continue;
    const { ydocState, format } = session;
    const copy = await copyEdits(filePath, ydocState, format);
    if (typeof copy !== "object") throw backupFailedError(filePath);
    pushNotification({
      id: generateNotificationId(),
      type: "unsaved-edits-kept",
      severity: "warning",
      message: `Tandem still held unsaved edits of an earlier ${path.basename(filePath)}. They were kept as a backup, which you can restore.`,
      documentId: docIdFromPath(filePath),
      backupName: copy.name,
      dedupKey: `unsaved-edits-kept:${docIdFromPath(filePath)}:${copy.name}`,
      timestamp: Date.now(),
    });
  }
  if (loaded) await deleteSession(filePath);
  if ((await sessionNamesNewestFirst(filePath)).length > 0) {
    throw Object.assign(new Error("An earlier session is in the way."), { code: "SESSION_LEFT" });
  }
}

/** A file can be over the limit on disk while its document is still open and holding the edits. */
function isOpen(filePath: string): boolean {
  // By path: a renamed document stays registered under its first path's id.
  return [...getOpenDocs().values()].some(
    (d) => d.source === "file" && pathsEqual(d.filePath, filePath),
  );
}

/**
 * Where the edits were copied to; `"never"` when no later try can do better;
 * `"retry"` when one can.
 */
type CopyResult = { at: string; name: string } | "never" | "retry";

/** Copy the session's text into a backup. */
async function copyEdits(filePath: string, ydocState: string, format: string): Promise<CopyResult> {
  if (!keepsUnsavedEditsOnDiscard({ format, source: "file" })) return "never";
  try {
    const text = await readSessionTextInWorker(ydocState, format);
    const kept = await keepUnsavedEdits(filePath, text, undefined, undefined, "user");
    const at = kept && docBackupSnapshotPath(filePath, resolveAppDataDir(), kept.name);
    return kept && at ? { at, name: kept.name } : "retry";
  } catch (err) {
    console.error("[StrandedEdits] could not copy the edits of %s:", filePath, err);
    // The same session needs the same memory and depth next time. Time depends on the machine.
    const reason = (err as { reason?: unknown } | null)?.reason;
    return reason === "parse-memory" || reason === "parse-depth" ? "never" : "retry";
  }
}

function strandedNotice(
  filePath: string,
  openError: unknown,
  copy: CopyResult,
): TandemNotification {
  const name = path.basename(filePath);
  const edits =
    typeof copy === "object"
      ? `Its unsaved edits were kept in a copy, which Tandem deletes after ${KEPT_DAYS} days: ${shortenHome(copy.at)}`
      : "Its unsaved edits could not be copied. Tandem still holds them, and will try " +
        (copy === "retry"
          ? "again the next time it starts."
          : `to restore them if the file can be opened within ${KEPT_DAYS} days.`);
  return {
    id: generateNotificationId(),
    type: "documents-not-reopened",
    severity: "warning",
    stay: true,
    message: `${name} ${whyNotOpened(openError)}, so its last session was not reopened. ${edits}`,
    dedupKey: noticeKey(filePath),
    timestamp: Date.now(),
  };
}

const noticeKey = (filePath: string) => `stranded-edits:${docIdFromPath(filePath)}`;

/** The document opened after all, so no later window should hear that it did not. */
export function withdrawStrandedNotice(filePath: string): void {
  removeStartupNotice(noticeKey(filePath));
}

/**
 * The `openError` for a restore that opened another document than the session's:
 * its folder was moved and linked back, say. The session is under the old path,
 * where nothing would ever read or announce it.
 */
export const OPENED_ELSEWHERE = new Error("opened under another path");

function whyNotOpened(err: unknown): string {
  if (isTooLargeError(err)) {
    return err.reason === "file-size"
      ? `was over Tandem's ${MAX_FILE_SIZE / (1024 * 1024)} MB limit`
      : "was too large for Tandem";
  }
  if (err === OPENED_ELSEWHERE) return "is now at another path";
  return (err as NodeJS.ErrnoException | null)?.code === "ENOENT"
    ? "was not found"
    : "could not be read";
}

/** Without the account name, and in a form that still works when pasted. */
function shortenHome(p: string): string {
  const home = process.platform === "win32" ? "%USERPROFILE%" : "~";
  return redactUserPaths(p, [{ path: homedir(), as: home }]);
}

/** Deliver the notice, and record it as told once Tandem's own window has it. */
function tell(notice: TandemNotification, record: () => Promise<void>): void {
  const told = () => {
    record().catch((err) =>
      console.error("[StrandedEdits] could not record the notice as shown:", err),
    );
  };
  console.error(`[Tandem] ${notice.message}`);
  if (ownWindowSubscriberCount() > 0) {
    pushNotification(notice);
    told();
    return;
  }
  // No window yet, as at boot: the first one to connect gets it.
  addStartupNotice(notice);
  onStartupNoticeDelivered(notice.dedupKey as string, () => {
    told();
    // Every later page load gets it again (startup-notices.ts), but one toast that
    // has to be closed by hand is enough.
    addStartupNotice({ ...notice, stay: undefined });
  });
}
