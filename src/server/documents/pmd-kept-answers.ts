/**
 * Form answers that saves of an open `.pmd` took out with their fields
 * (`file-io/pmd/form-answers.ts`), so that saving with a field back, after an
 * undo say, brings its answer back: it is in the file only, never in the document.
 *
 * In memory, until the file is closed or its content is replaced (a reload, a
 * restore), as the editor's undo is. Kept by Y.Doc, which a rename leaves as it
 * is. Document text: never in a log, a notice or an MCP result.
 */
import path from "node:path";
import type * as Y from "yjs";
import { crossBasename } from "../../shared/cross-basename.js";
import { generateNotificationId } from "../../shared/utils.js";
import type { FormAnswer } from "../file-io/pmd/form-answers.js";
import { onNextOwnWindow, ownWindowSubscriberCount, pushNotification } from "../notifications.js";
import { contentGeneration } from "./content-generation.js";

const kept = new WeakMap<Y.Doc, { generation: number; answers: readonly FormAnswer[] }>();

export function keptAnswers(doc: Y.Doc): readonly FormAnswer[] {
  const held = kept.get(doc);
  return held?.generation === contentGeneration(doc) ? held.answers : [];
}

const keep = (doc: Y.Doc, answers: readonly FormAnswer[]) =>
  void kept.set(doc, { generation: contentGeneration(doc), answers });

/** After a save reached the file: what it took out joins, what it put back goes. */
export function noteAnswers(
  doc: Y.Doc,
  saved: { removed: readonly FormAnswer[]; restored: readonly FormAnswer[] },
): void {
  const { removed, restored } = saved;
  if (removed.length === 0 && restored.length === 0) return;
  // The latest answer to a name is the one to keep. Of two in one file it is
  // the first, which is the one shown.
  const answers = new Map(keptAnswers(doc));
  for (const [name] of restored) answers.delete(name);
  for (const [name, value] of [...removed].reverse()) answers.set(name, value);
  keep(doc, [...answers]);
}

/** Hocuspocus put `to` in the place of `from` (`onDocSwapped`), which counts its content anew. */
export const moveKeptAnswers = (from: Y.Doc, to: Y.Doc): void => keep(to, keptAnswers(from));

/** The file was closed, and the same Y.Doc may serve its next opening. */
export const forgetAnswers = (doc: Y.Doc): void => void kept.delete(doc);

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
      message: `${crossBasename(filePath)}: ${notices.join(" ")}`,
      dedupKey: `form-answers:${path.resolve(filePath)}`,
      timestamp: Date.now(),
    });
  if (ownWindowSubscriberCount() > 0) tell();
  else onNextOwnWindow(tell);
}
