import { canCompareWithBackups } from "../../shared/constants";
import { canCopyAsPmd } from "../../shared/pmd/copy";
import type { TandemNotification } from "../../shared/types";
import type { FoundNotes, NoteMatch } from "../../shared/wikilink";
import type { CommentsExportSnapshot } from "../panels/comments-export";
import type { OpenTab } from "../types";
import { lookUpNote, openNote } from "../utils/follow-note";
import { PMD_COPY_KIND } from "../utils/pmd-copy";

export interface DocumentModalsDeps {
  getTabs: () => readonly OpenTab[];
  getActiveTabId: () => string | null;
  /** Another exclusive surface (Settings, Help, a wizard, a picker) is up. */
  isBlocked: () => boolean;
  isInSourceView: (documentId: string) => boolean;
  /** Freeze the active document's comments, or null when the editor isn't showing it yet. */
  captureComments: (fileName: string) => CommentsExportSnapshot | null;
  push: (notification: TandemNotification) => void;
}

type Open =
  | { kind: "version-history"; documentId: string }
  | { kind: "compare"; documentId: string }
  | { kind: "pmd-copy"; documentId: string }
  | { kind: "note-choice"; documentId: string; target: string; found: FoundNotes }
  | { kind: "comments-export"; documentId: string; snapshot: CommentsExportSnapshot };

/**
 * The windows that belong to one document: Version history (ADR-057 PR 2),
 * Compare with the file on disk (PR 4), Export comments, Save a copy as
 * Portable Markdown, and which note a `[[link]]` in it means. At most one is open. Each is fixed to the document it was opened for, because Claude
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

  /** The link being followed, and the lookup under way: the server does one per folder at a time. */
  let following: string | null = null;
  let looking: Promise<unknown> = Promise.resolve();

  async function openFound(note: NoteMatch): Promise<void> {
    const problem = await openNote(note);
    if (problem) say(`note-link:${note.filePath}`, "warning", problem);
  }

  /** Not over another exclusive surface, this module's own included. */
  const unavailable = () => deps.isBlocked() || open !== null;

  const docIdOf = (kind: Open["kind"]) => (open?.kind === kind ? open.documentId : null);

  return {
    get anyOpen() {
      return open !== null;
    },
    /** Of the document the open window is for. */
    get fileName() {
      return tab?.fileName ?? "";
    },
    get canCompare() {
      return tab !== undefined && canCompareWithBackups(tab);
    },
    get versionHistoryDocId() {
      return docIdOf("version-history");
    },
    get compareDocId() {
      return docIdOf("compare");
    },
    /** The document Compare is open for: its Keep and Reload are that document's. */
    get compareTab() {
      return open?.kind === "compare" ? tab : undefined;
    },
    /** The document a `.pmd` copy is being made of. */
    get pmdCopyTab() {
      return open?.kind === "pmd-copy" ? tab : undefined;
    },
    /** The notes a link could mean, and the link. */
    get noteChoice() {
      return open?.kind === "note-choice" ? open : null;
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
      // commit (see the conflict banner's mount comment in App.svelte).
      if (deps.isInSourceView(documentId)) {
        say("version-history-source-view", "info", "Leave source view to use Version history.");
        return;
      }
      open = { kind: "version-history", documentId };
    },

    /**
     * From the "changed on disk" banner. Its Reload would be undone by a stale
     * source-view draft's next commit, so never over source view (which hides
     * the banner anyway).
     */
    openCompare(documentId: string): void {
      if (unavailable() || !deps.getTabs().some((t) => t.id === documentId)) return;
      if (deps.isInSourceView(documentId)) return;
      open = { kind: "compare", documentId };
    },

    /**
     * From the palette and a tab's right-click menu. The copy is made on the
     * server from its own copy of the document, so any tab will do, but a
     * draft in source view is not in there yet.
     */
    openPmdCopy(documentId: string): void {
      if (unavailable()) return;
      const target = deps.getTabs().find((t) => t.id === documentId);
      if (!target) return;
      if (!canCopyAsPmd(target)) {
        say("pmd-copy-kind", "info", PMD_COPY_KIND);
        return;
      }
      if (deps.isInSourceView(documentId)) {
        say(
          `pmd-copy-source-view:${documentId}`,
          "info",
          `Leave source view in ${target.fileName} to save a Portable Markdown copy.`,
        );
        return;
      }
      open = { kind: "pmd-copy", documentId };
    },

    /**
     * Follow a `[[link]]` in the document on screen. An answer that comes after
     * the user has gone to another document, or opened a window, is dropped. So
     * is the second press of a double-click. Another link takes over from one
     * still being looked up.
     */
    async followNote(documentId: string, target: string): Promise<void> {
      const link = JSON.stringify([documentId, target]);
      if (unavailable() || following === link) return;
      following = link;
      await looking;
      if (following !== link) return;
      const lookup = lookUpNote(documentId, target);
      looking = lookup;
      const answer = await lookup;
      if (following !== link) return;
      if (!unavailable() && documentId === deps.getActiveTabId()) {
        if (answer.kind === "one") await openFound(answer.note);
        else if (answer.kind === "none") say(`note-link:${target}`, "warning", answer.message);
        else open = { kind: "note-choice", documentId, target, found: answer.found };
      }
      if (following === link) following = null;
    },

    /** One of the notes offered. */
    chooseNote(note: NoteMatch): void {
      open = null;
      void openFound(note);
    },

    /** From the annotations panel and the palette. The active document only. */
    openCommentsExport(documentId: string): void {
      if (unavailable()) return;
      // `captureComments` reads the active document, whatever the id.
      if (documentId !== deps.getActiveTabId()) return;
      const target = deps.getTabs().find((t) => t.id === documentId);
      if (!target) return;
      // Quotes are read from the editor, which source view unmounts.
      if (deps.isInSourceView(documentId)) {
        say("comments-export-source-view", "info", "Leave source view to export comments.");
        return;
      }
      const snapshot = deps.captureComments(target.fileName);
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
