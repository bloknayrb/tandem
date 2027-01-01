/**
 * Form answers that saves of an open `.pmd` took out with their fields
 * (`file-io/pmd/form-answers.ts`), so that undoing the deletion and saving
 * again brings them back: an answer is in the file only, never in the document.
 *
 * In memory, for as long as the file is open (a registry entry is one opening)
 * and its content is not replaced (a reload, a restore), as the editor's undo
 * is. Document text: never in a log, a notice or an MCP result.
 */
import path from "node:path";
import type * as Y from "yjs";
import { generateNotificationId } from "../../shared/utils.js";
import type { FormAnswer } from "../file-io/pmd/form-answers.js";
import { onNextOwnWindow, ownWindowSubscriberCount, pushNotification } from "../notifications.js";
import { contentGeneration } from "./content-generation.js";
import type { OpenDoc } from "./registry.js";

const kept = new WeakMap<OpenDoc, { generation: number; answers: FormAnswer[] }>();

export function keptAnswers(entry: OpenDoc | undefined, doc: Y.Doc): readonly FormAnswer[] {
  const held = entry && kept.get(entry);
  return held?.generation === contentGeneration(doc) ? held.answers : [];
}

/**
 * After a save reached the file: what it took out joins, what it put back goes.
 * `doc` is the document's now, which may not be the one that was saved.
 */
export function noteAnswers(
  entry: OpenDoc,
  doc: Y.Doc,
  saved: { removed: readonly FormAnswer[]; restored: readonly FormAnswer[] },
): void {
  const { removed, restored } = saved;
  if (removed.length === 0 && restored.length === 0) return;
  // One name has one entry (SPEC 2.3), and the latest answer is the one to keep.
  const answers = new Map(keptAnswers(entry, doc));
  for (const [name] of restored) answers.delete(name);
  for (const [name, value] of removed) answers.set(name, value);
  kept.set(entry, { generation: contentGeneration(doc), answers: [...answers] });
}

/** Hocuspocus put `to` in the place of `from` (`onDocSwapped`), which counts its content anew. */
export function moveKeptAnswers(entry: OpenDoc | undefined, from: Y.Doc, to: Y.Doc): void {
  const answers = [...keptAnswers(entry, from)];
  if (entry && answers.length > 0) {
    kept.set(entry, { generation: contentGeneration(to), answers });
  }
}

/**
 * Claude's save is answered to Claude, and the answers it took out were the
 * user's, so they hear of it in the editor, or in the next window when there
 * is none. `notices` count them.
 */
export function tellAnswersRemoved(source: string, filePath: string, notices: string[] = []): void {
  if (source !== "mcp" || notices.length === 0) return;
  const tell = () =>
    pushNotification({
      id: generateNotificationId(),
      type: "annotation-error",
      severity: "warning",
      message: `${path.basename(filePath)}: ${notices.join(" ")}`,
      dedupKey: `form-answers:${path.resolve(filePath)}`,
      timestamp: Date.now(),
    });
  if (ownWindowSubscriberCount() > 0) tell();
  else onNextOwnWindow(tell);
}
