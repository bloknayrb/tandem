import type { HocuspocusProvider } from "@hocuspocus/provider";
import type * as Y from "yjs";
import type { EditableTier } from "../shared/editable-tier";

export interface DocListEntry {
  id: string;
  filePath: string;
  fileName: string;
  format: string;
  readOnly: boolean;
  /**
   * "file" = a real on-disk document; "upload" = an ephemeral scratchpad or
   * uploaded file. Drives the rename affordance — only "file" docs are
   * renamable (scratchpads/uploads use Save As). See #1017.
   */
  source: "file" | "upload";
  /** Set by the server on a read-only document the user can edit (#1590). */
  editable?: EditableTier;
}

export interface OpenTab extends DocListEntry {
  ydoc: Y.Doc;
  provider: HocuspocusProvider;
}

/**
 * Single client-side definition of the rename affordance gate (#1017): only
 * real on-disk files (`source: "file"`) that aren't read-only can be renamed —
 * scratchpads/uploads use Save As, and the changelog plus every `.html` (#1798)
 * open read-only. The
 * server re-validates authoritatively in `renameDocument`; this mirrors it so
 * the three UI surfaces (TabItem `canRename`, the F2 handler, the
 * DocumentTabs trigger re-check) can't drift in what they offer.
 */
export function isRenamable(tab: Pick<DocListEntry, "source" | "readOnly">): boolean {
  return tab.source === "file" && !tab.readOnly;
}

// ---------------------------------------------------------------------------
// App info response from GET /api/info
// ---------------------------------------------------------------------------

/**
 * Shape returned by GET /api/info. Public fields are always present; loopback-
 * only fields (storagePath, tokenRotatedAt) are included only when the request
 * originates from 127.0.0.1.
 */
export interface AppInfoData {
  version: string;
  toolCount: number | null;
  mcpSdkVersion: string;
  transport?: "http" | "stdio";
  bindHost?: string;
  /** MCP HTTP port number. Undefined for stdio. */
  bindPort?: number;
  /** Loopback-only: absolute path to session storage directory. */
  storagePath?: string;
  /**
   * Loopback-only: identifies this server RUN. New on every boot — every
   * Hocuspocus provider pins it as its auth token so a Y.Doc that predates a
   * restart is rejected before it can merge back. Undefined for non-loopback
   * callers; stdio mode serves no `/api/info` at all, so the field is not
   * "null in stdio" — it is unreachable there.
   *
   * Emitted in the SAME `if (loopback)` block as `storagePath`, and scratchpad
   * recovery depends on that: the client only derives its install id once a
   * generation id has bootstrapped it. `tests/server/info-route.test.ts` pins
   * the two together.
   *
   * `null`, not just absent, for a loopback caller: `info.ts` sets it to
   * `deps.getGenerationId?.() ?? null` unconditionally inside the loopback
   * branch, so a loopback response with no generation yet assigned still
   * includes the field as `null` rather than omitting it.
   */
  generationId?: string | null;
  /**
   * Loopback-only: mtime of the auth token file in ms, or null if that file
   * does not exist.
   *
   * ABSENT means either a non-loopback caller OR that this server's token did
   * not come from that file (#1946 — the desktop sidecar takes it from the OS
   * keychain via `TANDEM_AUTH_TOKEN`, so the file has no reader). Absence must
   * keep meaning "say nothing", never "no token": every consumer gates on
   * `tokenRotatedAt !== undefined` and renders nothing when it is undefined.
   */
  tokenRotatedAt?: number | null;
  /** Absolute path to CHANGELOG.md on the server host. Undefined if not found at startup. */
  changelogPath?: string;
  /** Absolute path to docs/workflows.md on the server host. Undefined if not found at startup. */
  workflowsPath?: string;
  /** Absolute path to sample/welcome.md on the server host, sent even when the file is missing
   *  (#2605). Its presence shows the "Replay tutorial" button, which calls
   *  `POST /api/replay-tutorial`; never force-open this path, which reopens the edited copy. */
  welcomePath?: string;
  /** Absolute path to the licence text on the server host: `LICENSE.txt` in the desktop
   *  bundle, the bare `LICENSE` in a dev or npm tree. Undefined if not found at startup. */
  licensePath?: string;
}
