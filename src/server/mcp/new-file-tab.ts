/**
 * A document's content as a new file beside it, open in a tab of its own: Save
 * As on a `.pmd` (`convert.ts`) and the `.pmd` copy of a `.md` (`pmd-copy.ts`).
 * The new file must not take on anything Tandem keeps for another one, neither
 * by its name (`isRemembered`) nor by its text (`justWritten`).
 */
import { isPmdPath } from "../../shared/pmd/path.js";
import { docHash } from "../annotations/doc-hash.js";
import { commentChoice, forgetCommentChoice } from "../annotations/pmd-comment-store.js";
import { envelopeFilePresent } from "../annotations/store.js";
import { type OpenSuccess, openFromDisk, resolveOpenPath } from "../documents/open.js";
import { getOpenDocs } from "../documents/registry.js";
import { setAsideSession } from "../documents/stranded-edits.js";
import { freeNameBeside, writeBeside } from "../file-io/new-file-beside.js";
import { readRegularFile } from "../file-io/regular-file.js";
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
 * Open the new `.pmd` the user saved where they chose (`comments_export.rs`), so
 * under a name Tandem may remember (`isRemembered`). Two of those things go
 * first: the comment answer, with which the next save would put comments into
 * a file the user has not been asked about, and the session, which would show
 * the old file's text in place of this one's. Its comments come back, as they
 * do for any file that does. Throws, and opens nothing, when either can't go
 * or a tab still holds the old file; and before anything goes when `isNew`
 * says the file there is not the new one.
 */
export async function openChosenFile(
  filePath: string,
  isNew: (bytes: Buffer) => boolean,
): Promise<OpenSuccess> {
  const target = resolveOpenPath(filePath);
  if (isOpen(target)) {
    throw Object.assign(new Error("A tab still holds the file that was there."), {
      code: "ALREADY_OPEN",
    });
  }
  const bytes = await readRegularFile(target);
  if (!isPmdPath(target) || !Buffer.isBuffer(bytes) || !isNew(bytes)) {
    throw Object.assign(new Error("That is not the file just saved."), { code: "NOT_THE_COPY" });
  }
  await forgetCommentChoice(target);
  await setAsideSession(target);
  return openNewFile(target);
}

const isOpen = (filePath: string): boolean => {
  const hash = docHash(filePath);
  return [...getOpenDocs().values()].some((d) => docHash(d.filePath) === hash);
};

/**
 * Whether Tandem still holds something for a path no file is at: a tab, or the
 * comments, the comment answer, or the unsaved edits of a file deleted since.
 * A new file there would take them on as its own. Kept backups don't count:
 * nothing of theirs goes into a file unless the user restores one.
 */
async function isRemembered(candidate: string): Promise<boolean> {
  if (isOpen(candidate) || commentChoice(candidate) !== undefined) return true;
  if (await envelopeFilePresent(docHash(candidate))) return true;
  return (await sessionNamesNewestFirst(candidate)).length > 0;
}
