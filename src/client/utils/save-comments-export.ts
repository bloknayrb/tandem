import { readDefaultSaveDirectory } from "./default-directory";
import { saveWhereChosen } from "./native-save";

export type SaveExportOutcome =
  | { kind: "saved"; fileName: string }
  | { kind: "downloaded" }
  | { kind: "cancelled" }
  | { kind: "failed"; message: string };

/**
 * Save the exported comments where the user chooses. The open documents' paths
 * go along only so a review can't be saved over the file it reviews.
 */
export async function saveCommentsExport(
  contents: string,
  stem: string,
  openPaths: readonly string[],
): Promise<SaveExportOutcome> {
  const saved = await saveWhereChosen({
    save: (invoke) =>
      invoke<string | null>("save_comments_export", {
        stem,
        startDir: readDefaultSaveDirectory(),
        contents,
        openPaths,
      }),
    download: { content: contents, fileName: `${stem}-comments.md`, mime: "text/markdown" },
    unwritten: "The file couldn't be written there. Try another folder, or use Copy.",
    failed: "The file couldn't be saved. Use Copy instead.",
  });
  return saved.kind === "saved" ? { kind: "saved", fileName: saved.answer } : saved;
}
