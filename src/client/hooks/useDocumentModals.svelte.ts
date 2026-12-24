import { canCompareWithDisk } from "../../shared/constants";
import type { TandemNotification } from "../../shared/types";
import type { CommentsExportSnapshot } from "../panels/comments-export";
import type { OpenTab } from "../types";

export interface DocumentModalsDeps {
  getTabs: () => readonly OpenTab[];
  getActiveTabId: () => string | null;
  /** Another exclusive surface (Settings, Help, a wizard, a picker) is up. */
  isBlocked: () => boolean;
  isInSourceView: () => boolean;
  /** Freeze the active document's comments, or null when the editor isn't showing it yet. */
  captureComments: (documentId: string, fileName: string) => CommentsExportSnapshot | null;
  push: (notification: TandemNotification) => void;
}

type Open =
  | { kind: "version-history"; documentId: string }
  | { kind: "compare"; documentId: string }
  | { kind: "comments-export"; documentId: string; snapshot: CommentsExportSnapshot };

/**
 * The windows that belong to one document: Version history (ADR-057 PR 2),
 * Compare with the file on disk (PR 4) and Export comments. At most one is
 * open. Each is fixed to the document it was opened for, because Claude
 * switching the active tab must not retarget a restore or change what an
 * approved export says; it closes if that document's tab goes away.
 *
 * Call it during component init: it owns an `$effect`.
 */
export function createDocumentModals(deps: DocumentModalsDeps) {
  // Raw: the export snapshot holds whole records and is only ever replaced.
  let open = $state.raw<Open | null>(null);

  const tab = $derived.by(() => {
    const current = open;
    return current ? deps.getTabs().find((t) => t.id === current.documentId) : undefined;
  });

  // The document's tab went away (closed by the user or by Claude): close too.
  $effect(() => {
    if (open !== null && tab === undefined) open = null;
  });

  function say(id: string, severity: "info" | "warning", message: string): void {
    deps.push({
      id,
      type: "general-error",
      severity,
      message,
      dedupKey: id,
      timestamp: Date.now(),
    });
  }

  /** Not over another exclusive surface, this module's own included. */
  const unavailable = () => deps.isBlocked() || open !== null;

  const inSourceView = (documentId: string) =>
    documentId === deps.getActiveTabId() && deps.isInSourceView();

  const docIdOf = (kind: Open["kind"]) => (open?.kind === kind ? open.documentId : null);

  return {
    get anyOpen() {
      return open !== null;
    },
    get versionHistoryDocId() {
      return docIdOf("version-history");
    },
    get versionHistoryFileName() {
      return open?.kind === "version-history" ? (tab?.fileName ?? "") : "";
    },
    get versionHistoryCanCompare() {
      return open?.kind === "version-history" && tab !== undefined && canCompareWithDisk(tab);
    },
    get compareDocId() {
      return docIdOf("compare");
    },
    get compareFileName() {
      return open?.kind === "compare" ? (tab?.fileName ?? "") : "";
    },
    get commentsExport() {
      return open?.kind === "comments-export" ? open.snapshot : null;
    },

    close(): void {
      open = null;
    },

    /** The one entry point for the palette, the kept-edits banner and the activity tray's "View". */
    openVersionHistory(documentId: string): void {
      if (unavailable()) return;
      if (!deps.getTabs().some((t) => t.id === documentId)) {
        say(
          `version-history-closed:${documentId}`,
          "warning",
          "Reopen the document to see its version history.",
        );
        return;
      }
      // A restore from source view would be undone by the stale draft's next
      // commit (see the conflict banner's mount comment in App.svelte). Source
      // view is the active tab's state, so it only matters for the active document.
      if (inSourceView(documentId)) {
        say("version-history-source-view", "info", "Leave source view to use Version history.");
        return;
      }
      open = { kind: "version-history", documentId };
    },

    /** From the "changed on disk" banner. Read-only, so no source-view guard. */
    openCompare(documentId: string): void {
      if (unavailable() || !deps.getTabs().some((t) => t.id === documentId)) return;
      open = { kind: "compare", documentId };
    },

    /** From the annotations panel and the palette. The active document only. */
    openCommentsExport(documentId: string): void {
      if (unavailable()) return;
      const target = deps.getTabs().find((t) => t.id === documentId);
      if (!target) return;
      // Quotes are read from the editor, which source view unmounts.
      if (inSourceView(documentId)) {
        say("comments-export-source-view", "info", "Leave source view to export comments.");
        return;
      }
      const snapshot = deps.captureComments(documentId, target.fileName);
      if (!snapshot) {
        say(
          "comments-export-not-ready",
          "info",
          "The document is still opening. Try the export again in a moment.",
        );
        return;
      }
      open = { kind: "comments-export", documentId, snapshot };
    },
  };
}
