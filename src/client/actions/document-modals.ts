import { type ActionDeps, runBoundAction } from "./executor.js";
import type { Action } from "./registry.svelte.js";

/** Run `open` on the active document, or say there is none. */
function withActiveDoc(d: ActionDeps, open: (documentId: string) => void): void {
  const activeDocId = d.getActiveTabId();
  if (!activeDocId) {
    d.notify("warning", "No active document.");
    return;
  }
  open(activeDocId);
}

/** The palette's ways into the windows that belong to one document (`useDocumentModals`). */
export const DOCUMENT_MODAL_ACTIONS: readonly Action[] = [
  {
    // Palette-only: the on-ramp to the document's backups (#1086), every one
    // newest first, each restorable by name (ADR-057 PR 2). The MCP tool
    // (`tandem_restoreBackup`) remains Claude's surface (ADR-038). The id is
    // unchanged; the label names both what it is and what people search for.
    id: "restore-backup",
    label: "Version history: restore a backup…",
    group: "document",
    run() {
      runBoundAction("restore-backup", (d) => withActiveDoc(d, d.openVersionHistory));
    },
  },
  {
    // The way in when the annotations panel is hidden (margin view).
    id: "export-comments",
    label: "Export comments…",
    group: "document",
    run() {
      runBoundAction("export-comments", (d) => withActiveDoc(d, d.openCommentsExport));
    },
  },
  {
    // Also on a tab's right-click menu, in the desktop app.
    id: "pmd-copy",
    label: "Save a copy as Portable Markdown…",
    group: "document",
    run() {
      runBoundAction("pmd-copy", (d) => withActiveDoc(d, d.openPmdCopy));
    },
  },
];
