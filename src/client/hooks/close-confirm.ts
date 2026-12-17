import { Y_MAP_DIRTY, Y_MAP_DOCUMENT_META, Y_MAP_READ_ONLY_FILE } from "../../shared/constants";
import type { OpenTab } from "../types.js";

type Notify = (severity: "info" | "warning" | "error", message: string) => void;

/**
 * Ask before closing a tab whose unsaved edits are not in its file, where
 * nothing else will write them there. True: go ahead, as for every other tab.
 *
 * - #2273: a document whose saves a read-only file refused never autosaves, so
 *   its unsaved edits survive a close only in the session the server keeps for
 *   them. Keyed on the server's dirty mirror too, so an undo-to-clean does not
 *   cry wolf.
 * - A `.pmd` saves only when the user presses Save; its edits are kept in
 *   Version history on close (`keepsEditsOnClose` on the server).
 */
export async function confirmCloseWithUnsavedEdits(
  tab: Pick<OpenTab, "format" | "fileName" | "ydoc">,
  ask: (message: string) => Promise<boolean>,
): Promise<boolean> {
  const meta = tab.ydoc.getMap(Y_MAP_DOCUMENT_META);
  if (meta.get(Y_MAP_DIRTY) !== true) return true;
  if (meta.get(Y_MAP_READ_ONLY_FILE) !== undefined) {
    return ask(
      `${tab.fileName} is read-only on disk, so your edits haven't been saved to it. Close it anyway? Tandem keeps the edits and reopens the file the next time it starts.`,
    );
  }
  if (tab.format !== "pmd") return true;
  return ask(
    `${tab.fileName} has edits you haven't saved into the file. Close it anyway? Tandem keeps a copy of them in Version history. To write them to the file, press Cancel, then Save.`,
  );
}

/**
 * Say what the server did with a close, where the user needs to know: it kept
 * the unsaved edits in Version history, or it refused the close because it
 * could not keep them (`409 BACKUP_FAILED`, `routes/close.ts`).
 */
export async function reportCloseResult(
  closing: Promise<Response | null> | undefined,
  fileName: string,
  notify: Notify,
): Promise<void> {
  const res = await closing;
  if (!res) return;
  const body = (await res.json().catch(() => null)) as {
    error?: string;
    data?: { unsavedEditsKept?: boolean };
  } | null;
  if (res.ok && body?.data?.unsavedEditsKept === true) {
    notify("info", `Closed ${fileName}. Your unsaved edits are kept in Version history.`);
  } else if (res.status === 409 && body?.error === "BACKUP_FAILED") {
    notify(
      "error",
      `${fileName} was not closed: Tandem couldn't keep a copy of your unsaved edits. Save first, or try again.`,
    );
  }
}
