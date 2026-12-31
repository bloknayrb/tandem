import { isTauriRuntime } from "../tauri/runtime";
import { logClientWarning } from "./client-log";
import { downloadBlob } from "./download-blob";

/**
 * Save a file this window made where the user chooses. On the desktop the
 * native side opens the Save dialog and writes the file
 * (`src-tauri/src/comments_export.rs`), so this window never names a path to
 * write to; in a browser the file is downloaded.
 */

export type NativeSave =
  /** `fileName` is what the command gave: the file's name, or for a `.pmd` its whole path. */
  | { kind: "saved"; fileName: string }
  | { kind: "downloaded" }
  | { kind: "cancelled" }
  | { kind: "failed"; message: string };

/** What the command's error codes mean, whatever is being saved. */
const FAILURES: Record<string, string> = {
  busy: "A save window is already open.",
  "open-document": "That file is open in Tandem. Choose another name.",
  exists: "A file with that name already exists. Choose another name.",
  "not-a-file": "That name belongs to a link or a folder. Choose another name.",
  network: "Tandem can't open files on a network share. Choose a folder on this computer.",
};

type Invoke = typeof import("@tauri-apps/api/core").invoke;

export interface FileToSave {
  /** Call the native command. Each caller names its own, so a source scan can find it. */
  save: (invoke: Invoke) => Promise<string | null>;
  download: { content: string | Blob; fileName: string; mime: string };
  /** Said when the file couldn't be written there. */
  unwritten: string;
  /** Said for anything else. */
  failed: string;
}

export async function saveWhereChosen(file: FileToSave): Promise<NativeSave> {
  if (!isTauriRuntime()) {
    const { content, fileName, mime } = file.download;
    downloadBlob(content, fileName, mime);
    return { kind: "downloaded" };
  }
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const answer = await file.save(invoke);
    return answer === null ? { kind: "cancelled" } : { kind: "saved", fileName: answer };
  } catch (err) {
    logClientWarning("native-save", "failed", err);
    if (err === "write-failed") return { kind: "failed", message: file.unwritten };
    const known = typeof err === "string" && Object.hasOwn(FAILURES, err);
    return { kind: "failed", message: known ? FAILURES[err] : file.failed };
  }
}
