import { moveSavedCollapsed } from "../editor/extensions/heading-collapse.js";
import type { OpenTab } from "../types.js";

/**
 * Decide the active tab id after a server document-list reconcile.
 *
 * The active doc id is broadcast on every reconcile, but a local (keyboard/click)
 * tab switch is never propagated to the server — so the server keeps re-broadcasting
 * its own active id. A stale re-broadcast of an UNCHANGED active id must not clobber
 * the local switch; a genuine (re)activation — signalled by an advanced activation
 * epoch — must apply. See `setActiveDocId` / `getActiveDocEpoch` on the server.
 *
 * Pure function (no runes) so the epoch gate is unit-testable without a live provider.
 */
export function resolveActiveTabId(params: {
  /** Current local active tab id (may diverge from the server after a local switch). */
  prev: string | null;
  /** The server's active doc id from this reconcile (non-null; callers guard the null case). */
  serverActiveId: string;
  /** Ids the server currently lists as open. */
  serverIds: ReadonlySet<string>;
  /** Number of tabs removed in this reconcile (server no longer lists them). */
  removedCount: number;
  /** Activation epoch carried by this reconcile (null if the key is absent). */
  serverEpoch: number | null;
  /** Epoch the client last applied; null after the server restarted. */
  lastAppliedEpoch: number | null;
  /** The server's active id when the client last applied one, kept across a restart. */
  lastServerActiveId?: string | null;
}): string | null {
  const { prev, serverActiveId, serverIds, removedCount, serverEpoch, lastAppliedEpoch } = params;

  // First reconcile — nothing local to preserve.
  if (prev === null) return serverActiveId;

  // The locally-active tab was closed server-side — we must follow the server.
  if (!serverIds.has(prev)) return serverActiveId;

  // A different tab closed and the server's active matches our current tab —
  // keep current (no switch intended).
  if (removedCount > 0 && serverActiveId === prev) return prev;

  // First list after a restart, with the active document as it was: keep the tab
  // the user was on, since the server never hears about a tab click. A different
  // one was opened meanwhile, and is followed below.
  if (lastAppliedEpoch === null && serverActiveId === params.lastServerActiveId) return prev;

  // Genuine (re)activation: the epoch advanced since we last applied. Includes
  // re-opening the already-active doc (intentional focus-steal).
  if (serverEpoch !== lastAppliedEpoch) return serverActiveId;

  // Stale re-broadcast of an unchanged active id — preserve the local switch.
  return prev;
}

type ServerMetadata = Pick<
  OpenTab,
  "fileName" | "filePath" | "format" | "readOnly" | "source" | "editable"
>;

/**
 * A kept tab with the server's metadata for it, or the same object when nothing
 * drifted: preserving identity avoids needless rerenders. Folded sections are
 * stored by path and go along here: a tab in the background has no editor.
 */
export function withServerMetadata<T extends ServerMetadata>(
  tab: T,
  entry: ServerMetadata | undefined,
): T {
  if (!entry) return tab;
  const { fileName, filePath, format, readOnly } = entry;
  // `source` must be refreshed too (#1017): a scratchpad Save-As-to-disk (#827)
  // keeps the same documentId/room but flips source upload→file. Without this,
  // the promoted tab keeps a stale `source: "upload"` and the rename affordance
  // (gated on source === "file") stays disabled until a full reload.
  // `editable` goes with `readOnly`, which "Make editable" clears (#1590).
  const { source, editable } = entry;
  if (
    fileName === tab.fileName &&
    filePath === tab.filePath &&
    format === tab.format &&
    readOnly === tab.readOnly &&
    source === tab.source &&
    editable === tab.editable
  ) {
    return tab;
  }
  if (filePath !== tab.filePath) moveSavedCollapsed(tab.filePath, filePath);
  return { ...tab, fileName, filePath, format, readOnly, source, editable };
}
