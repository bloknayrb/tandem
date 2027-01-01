/**
 * The `.pmd` branch of `saveDocumentToDisk` (`document-service.ts`), moved here
 * so that file stays under its size ceiling. The merge and write themselves
 * are `documents/pmd-save.ts`.
 */

import type * as Y from "yjs";
import { Y_MAP_DOCUMENT_META, Y_MAP_EXTERNAL_CONFLICT } from "../../shared/constants.js";
import { withMcp } from "../../shared/origins.js";
import { docHash } from "../annotations/doc-hash.js";
import {
  type CommentChoice,
  commentChoice,
  recordCommentIds,
} from "../annotations/pmd-comment-store.js";
import { isEnvelopeUnread } from "../annotations/unread-envelope.js";
import { readPendingConflict } from "../documents/conflict.js";
import { markCleanIfUnchanged, snapshotDirtyVersion } from "../documents/dirty.js";
import {
  hiddenTextIsNews,
  hiddenTextIsTold,
  tellHiddenText,
} from "../documents/hidden-text-told.js";
import { mirrorCommentChoice } from "../documents/pmd-comment-choice.js";
import { syncFileComments } from "../documents/pmd-comments-in.js";
import { countOutgoing, outgoingComments } from "../documents/pmd-comments-out.js";
import { tellAnswersRemoved } from "../documents/pmd-kept-answers.js";
import { type PmdSaveOutcome, PmdSaveRefusal, savePmdToDisk } from "../documents/pmd-save.js";
import { endReadOnlyFileEpisode } from "../documents/read-only-file.js";
import type { OpenDoc } from "../documents/registry.js";
import { hiddenTextNotice } from "../file-io/pmd/hidden-text.js";
import { saveSession } from "../session/manager.js";
import { EXTERNAL_CONFLICT_SKIP_REASON, type SaveResult } from "./save-result.js";

/** The `error` result of a save that threw, announced on the notify stream as `noticeId`. */
export function failedSave(err: unknown, noticeId: string): SaveResult {
  const { code, syscall } = err as NodeJS.ErrnoException;
  return {
    status: "error",
    // cr-3 (#1816 follow-up): `triggerSave` (builtin.svelte.ts) always
    // prefixes this reason with "Save failed: ". A generic reason that
    // repeats the same phrase stutters — "Save failed: The save failed.
    // (EACCES)". Match Save-As's non-repeating "The document could not
    // be saved to that location." shape instead.
    reason: err instanceof PmdSaveRefusal ? err.message : "The document could not be saved.",
    errorCode: code,
    errorSyscall: syscall,
    noticeId,
    ...(err instanceof PmdSaveRefusal && err.spot ? { spot: err.spot } : {}),
  };
}

/**
 * The ids of what goes into the file, noted as ours before it is written. A
 * comment never costs an edit.
 */
async function noted(doc: Y.Doc, filePath: string, choice: CommentChoice) {
  try {
    const ids = outgoingComments(doc, choice).want.put.map((c) => c.id);
    await recordCommentIds(filePath, ids);
    return new Set(ids);
  } catch (err) {
    console.error("[Save] could not prepare a .pmd's comments:", errorKind(err));
    return undefined;
  }
}

const notedFor = (doc: Y.Doc, filePath: string, choice: CommentChoice | undefined) =>
  choice ? noted(doc, filePath, choice) : Promise.resolve(undefined);

/**
 * What goes into the file, worked out again after the wait for `noted`: its
 * places are of the tree `savePmdToDisk` snapshots, which the caller takes
 * with no await in between. One made meanwhile was not noted, so it waits for
 * the next save.
 */
function placed(doc: Y.Doc, choice: CommentChoice | undefined, ids: Set<string> | undefined) {
  if (!choice || !ids) return undefined;
  try {
    const out = outgoingComments(doc, choice);
    return { ...out, want: { ...out.want, put: out.want.put.filter((c) => ids.has(c.id)) } };
  } catch (err) {
    console.error("[Save] could not prepare a .pmd's comments:", errorKind(err));
    return undefined;
  }
}

/** How many comments wait for an answer; none when a damaged record keeps that from being told. */
function waiting(doc: Y.Doc): number {
  try {
    return countOutgoing(doc);
  } catch (err) {
    console.error("[Save] could not count a .pmd's comments:", errorKind(err));
    return 0;
  }
}

/** What kind of error: a message could quote a comment. */
const errorKind = (err: unknown) => (err instanceof Error ? err.name : "unknown");

function heldNotice(held: number): string[] {
  if (held === 0) return [];
  const some = held === 1 ? "1 comment isn't" : `${held} comments aren't`;
  return [
    `${some} in the file, because Solo mode is on. Save again after you switch to Tandem mode.`,
  ];
}

/**
 * Only the user's own save touches the file's comments, once they have answered
 * whether theirs go in (`pmd-comment-store.ts`). Claude's never does. Nor does
 * one that lacks the saved comments, since it would take them out of the file.
 */
function commentsTouched(filePath: string, byUser: boolean) {
  return {
    answered: byUser ? commentChoice(filePath) : undefined,
    mayTouch: byUser && !isEnvelopeUnread(docHash(filePath)),
  };
}

/**
 * What a save says of hidden text in the file. Claude's save answers Claude,
 * and says so each time: Claude never hears what the user is told. The user
 * sees nothing of that answer, so what is news to them goes to the editor.
 */
function hiddenNotice(doc: Y.Doc, filePath: string, r: PmdSaveOutcome, toClaude: boolean) {
  if (r.kind === "skipped") return [];
  const news = hiddenTextIsNews(doc, r.hidden);
  const holds = r.kind === "unchanged" ? "holds" : "now holds";
  if (news && toClaude) tellHiddenText(doc, holds, filePath);
  else if (news) hiddenTextIsTold(doc);
  return (toClaude ? r.hidden : news) ? [hiddenTextNotice(`The file ${holds}`)] : [];
}

/**
 * The `.pmd` branch of `saveDocumentToDisk`: a result to return now (skipped, or
 * saved with nothing to write), or the notices of a write to finish as usual.
 */
export async function savePmdBranch(
  id: string,
  doc: Y.Doc,
  docState: OpenDoc,
  {
    rawConflict,
    dirtySnapshot,
    source,
  }: {
    rawConflict: unknown;
    dirtySnapshot: ReturnType<typeof snapshotDirtyVersion>;
    source: "auto-save" | "manual" | "mcp";
  },
): Promise<{ done: SaveResult } | { notices?: string[] }> {
  const { answered, mayTouch } = commentsTouched(docState.filePath, source === "manual");
  const choice = mayTouch ? answered : undefined;
  const ids = await notedFor(doc, docState.filePath, choice);
  // No await from here to `savePmdToDisk`'s own snapshot of the tree.
  const out = placed(doc, choice, ids);
  const r = await savePmdToDisk({ id, doc, docState, rawConflict, comments: out?.want });
  if (r.kind === "skipped") {
    const conflict = r.skipCode === "EXTERNAL_CONFLICT";
    const reason = conflict
      ? EXTERNAL_CONFLICT_SKIP_REASON
      : (r.reason ?? "File modified externally");
    return { done: { status: "skipped", reason, skipCode: r.skipCode } };
  }
  r.notices.push(...hiddenNotice(doc, docState.filePath, r, source === "mcp"));
  tellAnswersRemoved(source, docState.filePath, r.answersRemoved);
  // A comment whose place was not known while the text differed from the file's
  // has one again, and the save may have moved others.
  syncFileComments(id, docState.filePath);
  if (mayTouch) {
    mirrorCommentChoice(doc, docState.filePath, choice ? undefined : waiting(doc));
  }
  if (out) r.notices.push(...heldNotice(out.held));
  else if (answered) r.notices.push("The comments in the file were left as they are.");
  const notices = r.notices.length > 0 ? r.notices : undefined;
  if (r.kind === "unchanged") {
    // Nothing written: the file already holds this text, so the saved-at
    // stamp is not touched. A pending conflict that survived the caller's
    // check is not a disk change (that one skips earlier), and the file now
    // matches the document, so it is resolved, as after a write: guarded,
    // since the watcher may have flagged a newer one during the merge.
    markCleanIfUnchanged(id, dirtySnapshot);
    const meta = doc.getMap(Y_MAP_DOCUMENT_META);
    if (rawConflict !== undefined && meta.get(Y_MAP_EXTERNAL_CONFLICT) === rawConflict) {
      withMcp(doc, () => meta.delete(Y_MAP_EXTERNAL_CONFLICT));
    }
    endReadOnlyFileEpisode(id, doc);
    // The session record still says dirty from the last autosave tick; a
    // restart would restore it and offer to keep edits the file already has.
    // Best effort: the next autosave tick rewrites it anyway.
    await saveSession(docState.filePath, docState.format, doc, {
      dirty: snapshotDirtyVersion(id) !== dirtySnapshot,
      conflict: readPendingConflict(doc),
    }).catch((err) => console.error("[Save] saveSession failed for", docState.filePath, err));
    return { done: { status: "saved", pmdNotices: notices } };
  }
  return { notices };
}
