/**
 * A document's content as a new file beside it, open in a tab of its own: Save
 * As on a `.pmd` (`convert.ts`) and the `.pmd` copy of a `.md` (`pmd-copy.ts`).
 * The new file must not take on anything Tandem keeps for another one, neither
 * by its name (`isRemembered`) nor by its text (`justWritten`).
 */
import { docHash } from "../annotations/doc-hash.js";
import { commentChoice, forgetCommentChoice } from "../annotations/pmd-comment-store.js";
import { envelopeFilePresent } from "../annotations/store.js";
import { type OpenSuccess, openFromDisk, resolveOpenPath } from "../documents/open.js";
import { getOpenDocs } from "../documents/registry.js";
import { freeNameBeside, writeBeside } from "../file-io/new-file-beside.js";
import { sessionNamesNewestFirst } from "../session/manager.js";

/** Write `text` beside `source` under a free name, and answer the path. */
export const writeNewFile = (source: string, ext: string, text: string): Promise<string> =>
  writeBeside(source, ext, text, isRemembered);

/** The name `writeNewFile` would use now. */
export const newFileName = (source: string, ext: string): Promise<string> =>
  freeNameBeside(source, ext, isRemembered);

export const openNewFile = (target: string): Promise<OpenSuccess> =>
  openFromDisk(target, { justWritten: true });

/**
 * Open the new file the user saved where they chose (`comments_export.rs`), so
 * under a name Tandem may remember. The one answer that matters is forgotten
 * first: with it, the next save would put the comments into a file the user
 * has not been asked about. Throws, and opens nothing, when it can't be.
 */
export async function openChosenFile(filePath: string): Promise<OpenSuccess> {
  await forgetCommentChoice(resolveOpenPath(filePath));
  return openNewFile(filePath);
}

/**
 * Whether Tandem still holds something for a path no file is at: a tab, or the
 * comments, the comment answer, or the unsaved edits of a file deleted since.
 * A new file there would take them on as its own. Kept backups don't count:
 * nothing of theirs goes into a file unless the user restores one.
 */
async function isRemembered(candidate: string): Promise<boolean> {
  const hash = docHash(candidate);
  if ([...getOpenDocs().values()].some((d) => docHash(d.filePath) === hash)) return true;
  if (commentChoice(candidate) !== undefined) return true;
  if (await envelopeFilePresent(hash)) return true;
  return (await sessionNamesNewestFirst(candidate)).length > 0;
}
