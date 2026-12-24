import { downloadBlob } from "../actions/builtin.svelte";
import { isTauriRuntime } from "../cowork/cowork-helpers";
import { logClientWarning } from "./client-log";
import { readDefaultSaveDirectory } from "./default-directory";

export type SaveExportOutcome =
  | { kind: "saved"; fileName: string }
  | { kind: "downloaded" }
  | { kind: "cancelled" }
  | { kind: "failed"; message: string };

const FAILURE_COPY: Record<string, string> = {
  busy: "A save window is already open.",
  "open-document": "That file is open in Tandem. Choose another name.",
  exists: "A file with that name already exists. Choose another name.",
  "not-a-file": "That name belongs to a link or a folder. Choose another name.",
  "write-failed": "The file couldn't be written there. Try another folder, or use Copy.",
};

/**
 * Save the exported comments where the user chooses. On the desktop the native
 * side opens the dialog and writes the file, so this window never names a path
 * to write to; it passes the open documents' paths only so a review can't be
 * saved over the file it reviews.
 */
export async function saveCommentsExport(
  contents: string,
  stem: string,
  openPaths: readonly string[],
): Promise<SaveExportOutcome> {
  if (!isTauriRuntime()) {
    downloadBlob(contents, `${stem}-comments.md`, "text/markdown");
    return { kind: "downloaded" };
  }
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const fileName = await invoke<string | null>("save_comments_export", {
      stem,
      startDir: readDefaultSaveDirectory(),
      contents,
      openPaths,
    });
    return fileName === null ? { kind: "cancelled" } : { kind: "saved", fileName };
  } catch (err) {
    logClientWarning("comments-export", "save-failed", err);
    const message = typeof err === "string" ? FAILURE_COPY[err] : undefined;
    return { kind: "failed", message: message ?? "The file couldn't be saved. Use Copy instead." };
  }
}
