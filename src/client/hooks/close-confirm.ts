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
  if (!hasEditsToConfirm(tab)) return true;
  if (tab.ydoc.getMap(Y_MAP_DOCUMENT_META).get(Y_MAP_READ_ONLY_FILE) !== undefined) {
    return ask(
      `${tab.fileName} is read-only on disk, so your edits haven't been saved to it. Close it anyway? Tandem keeps the edits and reopens the file the next time it starts.`,
    );
  }
  return ask(
    `${tab.fileName} has edits you haven't saved into the file. Close it anyway? Tandem keeps a copy of them in Version history. To write them to the file, press Cancel, then Save. If Tandem can't save into this file, Save As writes them to a Markdown copy.`,
  );
}

/** Will `confirmCloseWithUnsavedEdits` ask about this tab? (Its dirty mirror, so a judgment only.) */
function hasEditsToConfirm(tab: Pick<OpenTab, "format" | "ydoc">): boolean {
  const meta = tab.ydoc.getMap(Y_MAP_DOCUMENT_META);
  if (meta.get(Y_MAP_DIRTY) !== true) return false;
  return meta.get(Y_MAP_READ_ONLY_FILE) !== undefined || tab.format === "pmd";
}

/**
 * The order a bulk close (Close Others, to the Left, to the Right) works in:
 * every tab that closes without a question first, then the ones that ask, each
 * group in its own order. A Cancel stops the batch (#1824 item H), so before
 * this a Cancel on a dirty tab also kept every clean tab after it open.
 */
export function quietClosesFirst(
  ids: Iterable<string>,
  tabs: readonly OpenTab[],
  asksElsewhere: (tab: OpenTab) => boolean,
): string[] {
  const all = [...ids];
  const asks = (id: string) => {
    const tab = tabs.find((t) => t.id === id);
    return !!tab && (asksElsewhere(tab) || hasEditsToConfirm(tab));
  };
  const asking = new Set(all.filter(asks));
  return [...all.filter((id) => !asking.has(id)), ...all.filter((id) => asking.has(id))];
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
 * user's Cancel alone, and a bulk close stops on it, so one refused tab must
 * not stop the rest.
 */
export async function closeAndDrop(
  tab: Pick<OpenTab, "format" | "fileName">,
  wasActive: boolean,
  steps: CloseSteps,
): Promise<boolean> {
  const report = (discard?: boolean) =>
    reportCloseResult(steps.close(discard), tab.fileName, steps.notify);
  if (!closeMayBeRefused(tab)) {
    steps.drop();
    void report();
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
  return `${tab.fileName} was not closed: Tandem couldn't keep a copy of your unsaved edits. Close it anyway and lose them?`;
}

/** What became of a close: it landed, it was refused for want of a backup, or the document may still be open. */
export type CloseOutcome = "closed" | "refused" | "open";

/**
 * Say what the server did with a close, where the user needs to know: it kept
 * the unsaved edits in Version history. "refused": it could not keep them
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
    data?: { unsavedEditsKept?: boolean };
  } | null;
  if (res.status === 409 && body?.error === "BACKUP_FAILED") return "refused";
  if (!res.ok) return "open";
  if (body?.data?.unsavedEditsKept === true) {
    notify("info", `Closed ${fileName}. Your unsaved edits are kept in Version history.`);
  }
  return "closed";
}
