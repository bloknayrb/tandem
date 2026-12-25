import { API_CONVERT } from "../../shared/api-paths.js";
import { API_BASE } from "../utils/fileUpload.js";
import { currentActionDeps, notifyUser } from "./executor.js";

/**
 * After a .pmd save: one toast for what it changed in the file's comments
 * section (a comment moved or made whole-document, a highlight dropped).
 */
export function notifyPmdSave(json: { data?: { pmdNotices?: string[] } } | null): void {
  const notices = json?.data?.pmdNotices ?? [];
  if (notices.length > 0) notifyUser("info", `Saved. ${notices.join(" ")}`);
}

/** A failed save, as `/api/save` answers it. */
interface FailedSave {
  reason?: string;
  errorCode?: string;
  noticeId?: string;
  spot?: { from: number; to: number };
}

/**
 * Tell the user a save they asked for failed, and scroll to the text it could
 * not write when the server knows it (#2799).
 *
 * The server announces the same failure on the notify stream, which may be
 * down, so it is said here too, under the server's notice id: whichever comes
 * second is dropped (`useNotifications`). Hence the document id and the type,
 * which give this copy the tray's Retry as well.
 */
export function reportSaveError(documentId: string, result: FailedSave): void {
  const reason = result.reason ?? "The document could not be saved.";
  // Named as the server's copy names it, since either may be the one that stays.
  const deps = currentActionDeps();
  const path = deps?.getActiveTabId() === documentId ? deps.getActiveDocumentPath() : null;
  const what = path ? `Save failed for ${path.split(/[\\/]/).pop()}` : "Save failed";
  notifyUser("error", `${what}: ${reason}`, {
    type: "save-error",
    // Shown after the message, when it adds anything (`formatActivityMessage`).
    errorCode: result.errorCode,
    documentId,
    id: result.noticeId,
    dedupKey: `manual:${documentId}`,
  });
  if (result.spot) deps?.revealInDocument(documentId, result.spot);
}

let exportInflight = false;

/**
 * Export a copy of a .pmd document as Markdown (`POST /api/convert`): the
 * server writes `<name>.md` beside the file, never over an existing one, and
 * opens it in a new tab. This is the .pmd tab's Save As, and the way out when
 * its own file cannot take a save.
 */
export async function exportMarkdownCopy(
  documentId: string,
  notify: (severity: "info" | "warning" | "error", message: string) => void,
): Promise<boolean> {
  if (exportInflight) {
    notify("info", "An export is already in progress…");
    return false;
  }
  exportInflight = true;
  try {
    const res = await fetch(`${API_BASE}${API_CONVERT}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ documentId }),
    });
    const body = (await res.json().catch(() => null)) as {
      data?: { fileName?: string };
      message?: string;
    } | null;
    if (!res.ok) {
      notify("error", `Export failed: ${body?.message ?? `HTTP ${res.status}`}`);
      return false;
    }
    const name = body?.data?.fileName;
    notify(
      "info",
      name
        ? `Exported a copy as ${name}; it is open in a new tab.`
        : "Exported a copy as Markdown.",
    );
    return true;
  } catch (err) {
    console.warn("[Tandem] Export request failed:", err);
    notify("error", "Export failed — check your connection and try again.");
    return false;
  } finally {
    exportInflight = false;
  }
}
