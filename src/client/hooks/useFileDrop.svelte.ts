import { DOCX_UNSUPPORTED_MESSAGE } from "../../shared/constants.js";
import type { TandemNotification } from "../../shared/types.js";
import { isTauriRuntime } from "../cowork/cowork-helpers";
import { postUpload } from "../utils/post-upload.js";
import { isWordFile } from "../utils/server-paths.js";

export interface FileDropState {
  readonly fileDragOver: boolean;
  handleEditorDragOver: (e: DragEvent) => void;
  handleEditorDragLeave: (e: DragEvent) => void;
  handleEditorDrop: (e: DragEvent) => Promise<void>;
}

/**
 * Svelte 5 port of `useFileDrop`.
 *
 * Manages file drag-and-drop on the editor area.
 * Uploads dropped files to the Tandem server via POST /api/upload.
 *
 * `push` is required so a refused upload reaches a toast rather than only the
 * console. The server's message is shown as-is.
 */
export function createFileDrop(push: (n: TandemNotification) => void): FileDropState {
  let fileDragOver = $state(false);

  const notify = (message: string) =>
    push({
      id: `file-drop-failed-${Date.now()}`,
      type: "general-error",
      severity: "warning",
      message,
      dedupKey: "file-drop-failed",
      timestamp: Date.now(),
    });

  const handleEditorDragOver = (e: DragEvent) => {
    // In Tauri with dragDropEnabled: true, native drops are routed through
    // useTauriFileDrop. Guard prevents double-overlay-state updates if the
    // WebView also fires HTML5 dragover during native DnD.
    if (isTauriRuntime()) return;
    if (e.dataTransfer?.types.includes("Files")) {
      e.preventDefault();
      fileDragOver = true;
    }
  };

  const handleEditorDragLeave = (e: DragEvent) => {
    if (isTauriRuntime()) return;
    if (
      e.currentTarget === e.target ||
      !(e.currentTarget as Node).contains(e.relatedTarget as Node)
    ) {
      fileDragOver = false;
    }
  };

  const handleEditorDrop = async (e: DragEvent) => {
    if (isTauriRuntime()) return;
    fileDragOver = false;
    if (!e.dataTransfer?.files.length) return;
    e.preventDefault();
    const file = e.dataTransfer.files[0];
    // Refused here rather than by the server: read as text and sent as JSON, a
    // large Word file would pass the body limit first and be called too big.
    if (isWordFile(file.name)) {
      notify(`Couldn't open ${file.name}: ${DOCX_UNSUPPORTED_MESSAGE}`);
      return;
    }
    try {
      const response = await postUpload(file);
      if (!response.ok) {
        const body = await response.json().catch(() => ({ message: "Upload failed" }));
        const reason =
          (body as Record<string, string>).message ?? (body as Record<string, string>).error;
        console.error("[useFileDrop] Upload failed:", response.status, reason);
        notify(`Couldn't open ${file.name}: ${reason ?? "the upload was refused."}`);
      }
    } catch (err) {
      // Reading the file rejects with a DOMException, a failed fetch doesn't.
      if (err instanceof DOMException) {
        console.error("[useFileDrop] Could not read the dropped file:", err.name);
        notify(`Couldn't open ${file.name}: the browser couldn't read the file.`);
        return;
      }
      console.error("[useFileDrop] Server unreachable — file drop ignored");
      notify(`Couldn't open ${file.name}: Tandem's server isn't reachable.`);
    }
  };

  return {
    get fileDragOver() {
      return fileDragOver;
    },
    handleEditorDragOver,
    handleEditorDragLeave,
    handleEditorDrop,
  };
}
