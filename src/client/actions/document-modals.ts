import type { ActionDeps } from "./executor.js";

/** Run `open` on the active document, or say there is none. */
function withActiveDoc(d: ActionDeps, open: (documentId: string) => void): void {
  const activeDocId = d.getActiveTabId();
  if (!activeDocId) {
    d.notify("warning", "No active document.");
    return;
  }
  open(activeDocId);
}

/**
 * Open the Version history for the active document: every backup, newest
 * first, each restorable by name (`VersionHistoryModal.svelte`). The MCP tool
 * (`tandem_restoreBackup`) remains Claude's surface (ADR-038).
 */
export function openVersionHistoryOfActiveDoc(d: ActionDeps): void {
  withActiveDoc(d, d.openVersionHistory);
}

/** Open Export comments for the active document (`CommentsExportModal.svelte`). */
export function openCommentsExportOfActiveDoc(d: ActionDeps): void {
  withActiveDoc(d, d.openCommentsExport);
}
