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
    `${tab.fileName} has edits you haven't saved into the file. Close it anyway? Tandem keeps a copy of them in Version history. To write them to the file, press Cancel, then Save. If Tandem can't save into this file, Save As writes them to a Markdown copy.`,
  );
}

/**
 * Can the server refuse this close? Where it keeps the unsaved edits first
 * (`keepsEditsOnClose`): a dirty `.pmd`. Judged by format alone, because the
 * server reads its own dirty state and the browser's mirror can lag a
 * keystroke still on its way.
 */
function closeMayBeRefused(tab: Pick<OpenTab, "format">): boolean {
  return tab.format === "pmd";
}

interface CloseSteps {
  /** Ask the server to close the tab (it switches the active tab away first). */
  close: () => Promise<Response | null> | undefined;
  /** Drop the tab's local state: recovery copy, closed-tab record, draft, scroll position. */
  drop: () => void;
  /** Make the tab active again, after a refused close. */
  reactivate: () => void;
  /** False once the workspace is torn down: nothing runs after the await then. */
  alive: () => boolean;
  notify: Notify;
}

/**
 * Close a tab and drop its local state. A close the server can refuse is
 * awaited first, and a refusal keeps the tab whole and active again; any other
 * close drops the state before it lands. True either way: false is the user's
 * Cancel alone, and a bulk close stops on it, so one refused tab must not
 * stop the rest.
 */
export async function closeAndDrop(
  tab: Pick<OpenTab, "format" | "fileName">,
  wasActive: boolean,
  steps: CloseSteps,
): Promise<boolean> {
  const report = () => reportCloseResult(steps.close(), tab.fileName, steps.notify);
  if (!closeMayBeRefused(tab)) {
    steps.drop();
    void report();
    return true;
  }
  const closed = await report();
  if (!steps.alive()) return closed;
  if (closed) steps.drop();
  else if (wasActive) steps.reactivate();
  return true;
}

/**
 * Say what the server did with a close, where the user needs to know: it kept
 * the unsaved edits in Version history, or it refused the close because it
 * could not keep them (`409 BACKUP_FAILED`, `routes/close.ts`). True only when
 * the close landed (or no request was made): a failed request or any refusal
 * may leave the document open, so its local state must stay.
 */
export async function reportCloseResult(
  closing: Promise<Response | null> | undefined,
  fileName: string,
  notify: Notify,
): Promise<boolean> {
  if (closing === undefined) return true;
  const res = await closing;
  if (!res) return false;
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
    return false;
  }
  return res.ok;
}
