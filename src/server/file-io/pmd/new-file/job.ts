/**
 * The two halves of making a copy, run in a pages worker started for it alone
 * (`pmd-new-file.ts`): the draft waits here while the main side, which alone
 * may read files, fetches the pictures it names.
 */
import type { PageSize } from "../../../../shared/pmd/copy.js";
import { type Draft, readMarkdown } from "./convert.js";
import { type CopyPicture, type WrittenCopy, writeCopy } from "./write.js";

let draft: Draft | null = null;

/** The addresses of the pictures the text names, or null when it nests too deep to read. */
export function readCopy(markdown: string, name: string, maxDepth: number): string[] | null {
  draft = readMarkdown(markdown, name, maxDepth);
  return draft?.pictures ?? null;
}

/** The copy, or null when it would have nothing on its pages. Once per `readCopy`. */
export function finishCopy(pictures: CopyPicture[], pageSize: PageSize): WrittenCopy | null {
  const read = draft;
  draft = null;
  if (!read) throw new Error("There is no draft to finish");
  return writeCopy(read, pictures, pageSize);
}
