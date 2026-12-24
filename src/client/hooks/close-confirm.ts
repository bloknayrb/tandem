import {
  Y_MAP_DIRTY,
  Y_MAP_DOCUMENT_META,
  Y_MAP_EXTERNAL_CONFLICT,
  Y_MAP_READ_ONLY_FILE,
} from "../../shared/constants";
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
 *   Version history on close (`keepsEditsOnClose` on the server), or, while its
 *   keep-or-reload question is unanswered, in its session.
 *
 * Only the server knows which of the two a close will use (a file can turn
 * read-only unseen), so no question here names Version history: the message
 * after the close says where the edits went.
 */
export async function confirmCloseWithUnsavedEdits(
  tab: Pick<OpenTab, "format" | "fileName" | "ydoc">,
  ask: (message: string) => Promise<boolean>,
): Promise<boolean> {
  if (!hasEditsToConfirm(tab)) return true;
  const meta = tab.ydoc.getMap(Y_MAP_DOCUMENT_META);
  if (meta.get(Y_MAP_READ_ONLY_FILE) !== undefined) {
    return ask(
      `${tab.fileName} is read-only on disk, so your edits haven't been saved to it. Close it anyway? Tandem keeps the edits, and they come back when you open the file again or Tandem next starts.`,
    );
  }
  if (meta.get(Y_MAP_EXTERNAL_CONFLICT) !== undefined) {
    return ask(
      `${tab.fileName} has edits you haven't saved into the file. Close it anyway? Tandem keeps the edits, and they come back when you open the file again or Tandem next starts. To write them to the file, press Cancel, open its tab, choose "Keep my edits", then Save.`,
    );
  }
  return ask(
    `${tab.fileName} has edits you haven't saved into the file. Close it anyway? Tandem keeps a copy of them. To write them to the file, press Cancel, then Save. If Tandem can't save into this file, Save As writes them to a Markdown copy.`,
  );
}

/** Will `confirmCloseWithUnsavedEdits` ask about this tab? (Its dirty mirror, so a judgment only.) */
function hasEditsToConfirm(tab: Pick<OpenTab, "format" | "ydoc">): boolean {
  const meta = tab.ydoc.getMap(Y_MAP_DOCUMENT_META);
  if (meta.get(Y_MAP_DIRTY) !== true) return false;
  return meta.get(Y_MAP_READ_ONLY_FILE) !== undefined || tab.format === "pmd";
}

/**
 * Run a bulk close (Close Others, to the Left, to the Right). Every tab that
 * closes without a question goes first, then the ones that ask, each group in
 * its own order. A Cancel stops the asking (#1824 item H): after it, a tab
 * that asks now is skipped, but a quiet one still closes, so a Cancel never
 * keeps a clean tab open, even one whose dirty mirror landed mid-batch.
 * `close` answers false for the user's Cancel alone.
 */
export async function closeQuietFirst(
  ids: Iterable<string>,
  getTabs: () => readonly OpenTab[],
  asksElsewhere: (tab: OpenTab) => boolean,
  close: (id: string) => Promise<boolean>,
): Promise<void> {
  const asks = (id: string) => {
    const tab = getTabs().find((t) => t.id === id);
    return !!tab && (asksElsewhere(tab) || hasEditsToConfirm(tab));
  };
  const all = [...ids];
  const asking = new Set(all.filter(asks));
  let cancelled = false;
  for (const id of [...all.filter((id) => !asking.has(id)), ...asking]) {
    if (cancelled && asks(id)) continue;
    if (!(await close(id))) cancelled = true;
  }
}

/**
 * Can the server refuse this close? Where it keeps the unsaved edits first: a
 * dirty `.pmd` (`keepsEditsOnClose`), and any document whose session holds the
 * only copy of them (a pending conflict, a read-only file). Not judged by the
 * dirty mirror, which can lag a keystroke still on its way.
 */
function closeMayBeRefused(tab: Pick<OpenTab, "format" | "ydoc">): boolean {
  const meta = tab.ydoc.getMap(Y_MAP_DOCUMENT_META);
  return (
    tab.format === "pmd" ||
    meta.get(Y_MAP_READ_ONLY_FILE) !== undefined ||
    meta.get(Y_MAP_EXTERNAL_CONFLICT) !== undefined
  );
}

interface CloseSteps {
  /**
   * Ask the server to close the tab (it switches the active tab away first).
   * `discard`: close without keeping the unsaved edits, after the user agreed.
   */
  close: (discard?: boolean) => Promise<Response | null> | undefined;
  /** Drop the tab's local state: recovery copy, closed-tab record, draft, scroll position. */
  drop: () => void;
  /** Make the tab active again, after a refused close (if it is still open). */
  reactivate: () => void;
  /** False once the workspace is torn down: nothing runs after the await then. */
  alive: () => boolean;
  /** The workspace's confirm dialog. */
  ask: (message: string) => Promise<boolean>;
  notify: Notify;
}

/**
 * Close a tab and drop its local state. A close the server can refuse is
 * awaited first. Where it refused because it could not keep the unsaved
 * edits, the user may close anyway and lose them (or the tab could never be
 * closed: a file Tandem can't save into has no Save either); any other
 * refusal keeps the tab whole and active again. A close that cannot be
 * refused drops the state before it lands. True either way: false is the
 * user's Cancel alone, and a bulk close stops asking after it, so one refused
 * tab must not stop the rest.
 */
export async function closeAndDrop(
  tab: Pick<OpenTab, "format" | "fileName" | "ydoc">,
  wasActive: boolean,
  steps: CloseSteps,
): Promise<boolean> {
  const report = (discard?: boolean) =>
    reportCloseResult(steps.close(discard), tab.fileName, steps.notify);
  if (!closeMayBeRefused(tab)) {
    steps.drop();
    void report().then((outcome) => {
      // The file turned read-only unseen, and the server could not keep the edits.
      if (outcome === "refused" && steps.alive()) steps.notify("error", notKeptText(tab));
    });
    return true;
  }
  let outcome = await report();
  if (outcome === "refused" && steps.alive() && (await steps.ask(closeAnywayPrompt(tab)))) {
    outcome = await report(true);
  }
  if (!steps.alive()) return true;
  if (outcome === "closed") steps.drop();
  else if (wasActive) steps.reactivate();
  return true;
}

function closeAnywayPrompt(tab: Pick<OpenTab, "fileName">): string {
  return `${notKeptText(tab)} Close it anyway and lose them?`;
}

function notKeptText(tab: Pick<OpenTab, "fileName">): string {
  return `${tab.fileName} was not closed: Tandem couldn't keep a copy of your unsaved edits.`;
}

/** What became of a close: it landed, it was refused for want of a backup, or the document may still be open. */
export type CloseOutcome = "closed" | "refused" | "open";

/**
 * Say what the server did with a close, where the user needs to know: it kept
 * the unsaved edits, in Version history or in the saved session. "refused": it could not keep them
 * (`409 BACKUP_FAILED`, `routes/close.ts`) and closed nothing. "open": a
 * failed request or any other refusal, which may leave the document open, so
 * its local state must stay. A close with no request made counts as closed.
 */
export async function reportCloseResult(
  closing: Promise<Response | null> | undefined,
  fileName: string,
  notify: Notify,
): Promise<CloseOutcome> {
  if (closing === undefined) return "closed";
  const res = await closing;
  if (!res) return "open";
  const body = (await res.json().catch(() => null)) as {
    error?: string;
    data?: { unsavedEditsKept?: boolean; sessionKept?: boolean };
  } | null;
  if (res.status === 409 && body?.error === "BACKUP_FAILED") return "refused";
  if (!res.ok) return "open";
  if (body?.data?.unsavedEditsKept === true) {
    notify("info", `Closed ${fileName}. Your unsaved edits are kept in Version history.`);
  } else if (body?.data?.sessionKept === true) {
    notify(
      "info",
      `Closed ${fileName}. Your unsaved edits are kept, and come back when you open the file again or Tandem next starts.`,
    );
  }
  return "closed";
}
