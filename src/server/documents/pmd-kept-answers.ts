/**
 * Form answers that saves of an open `.pmd` took out with their fields
 * (`file-io/pmd/form-answers.ts`), so that saving with a field back, after an
 * undo say, brings its answer back: it is in the file only, never in the document.
 *
 * A restore from Version history brings back the version's text, so the
 * version's answers stand in for these. They are held apart: after a restore of
 * another version, or of unsaved edits (text only), an answer of a version the
 * user turned away from must not come back.
 *
 * In memory, until the file is closed or reloaded, as the editor's undo is.
 * Kept by Y.Doc, which a rename leaves as it is. Document text: never in a log,
 * a notice or an MCP result.
 */
import path from "node:path";
import type * as Y from "yjs";
import { crossBasename } from "../../shared/cross-basename.js";
import { generateNotificationId } from "../../shared/utils.js";
import type { FormAnswer } from "../file-io/pmd/form-answers.js";
import { onNextOwnWindow, ownWindowSubscriberCount, pushNotification } from "../notifications.js";
import { contentGeneration } from "./content-generation.js";

interface Kept {
  /** Taken out by saves. */
  saved: readonly FormAnswer[];
  /** Of the version the text was restored from, in place of `saved`. */
  version?: readonly FormAnswer[];
}

const NONE: Kept = { saved: [] };
/** `since`: the first generation that was this same document, before any `carryAnswers`. */
const kept = new WeakMap<Y.Doc, Kept & { generation: number; since: number }>();

const current = (doc: Y.Doc) => {
  const held = kept.get(doc);
  return held?.generation === contentGeneration(doc) ? held : undefined;
};
const heldFor = (doc: Y.Doc): Kept => current(doc) ?? NONE;
/** Since when `doc` has been the document it is now. */
const sinceWhen = (doc: Y.Doc): number => current(doc)?.since ?? contentGeneration(doc);

const keep = (doc: Y.Doc, { saved, version }: Kept, since = sinceWhen(doc)) =>
  void kept.set(doc, { generation: contentGeneration(doc), since, saved, version });

export function keptAnswers(doc: Y.Doc): readonly FormAnswer[] {
  const { saved, version } = heldFor(doc);
  return version ?? saved;
}

/** `swap` replaces the content with an edited version of the same document (the source view). */
export function carryAnswers<T>(doc: Y.Doc, swap: () => T): T {
  const held = heldFor(doc);
  const since = sinceWhen(doc);
  try {
    return swap();
  } finally {
    keep(doc, held, since);
  }
}

/** Whether the content of that `generation` was this same document, edited since or not. */
export const isSameDocument = (doc: Y.Doc, generation: number): boolean =>
  generation >= sinceWhen(doc);

/** After a save reached the file: what it took out joins, what it put back goes. */
export function noteAnswers(
  doc: Y.Doc,
  saved: { removed: readonly FormAnswer[]; restored: readonly FormAnswer[] },
): void {
  const { removed, restored } = saved;
  if (removed.length === 0 && restored.length === 0) return;
  // The latest answer to a name is the one to keep. Of two in one file it is
  // the first, which is the one shown.
  const after = (was: readonly FormAnswer[]): FormAnswer[] => {
    const answers = new Map(was);
    for (const [name] of restored) answers.delete(name);
    for (const [name, value] of [...removed].reverse()) answers.set(name, value);
    return [...answers];
  };
  const { saved: taken, version } = heldFor(doc);
  keep(doc, { saved: after(taken), version: version && after(version) });
}

/**
 * Run `swap`, which puts the text of a backup in the document's place, and keep
 * that backup's answers: `undefined` for one that is text only. If `swap`
 * throws, what was kept before stays.
 */
export function keepThroughRestore<T>(
  doc: Y.Doc,
  version: readonly FormAnswer[] | undefined,
  swap: () => T,
): T {
  // A swap that fails can have counted the content anew already.
  let now = heldFor(doc);
  try {
    const result = swap();
    now = { saved: now.saved, version };
    return result;
  } finally {
    keep(doc, now);
  }
}

/** Hocuspocus put `to` in the place of `from` (`onDocSwapped`), which counts its content anew. */
export const moveKeptAnswers = (from: Y.Doc, to: Y.Doc): void => keep(to, heldFor(from));

/** The file was closed, and the same Y.Doc may serve its next opening. */
export const forgetAnswers = (doc: Y.Doc): void => void kept.delete(doc);

/**
 * Claude's save is answered to Claude, and the answers it took out or put back
 * are the user's, so they hear of it in the editor, or in the next window when
 * there is none. `notices` count them.
 */
export function tellAnswersMoved(source: string, filePath: string, notices: string[] = []): void {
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
