import type * as Y from "yjs";
import { API_REMOVE_ANNOTATION } from "../../../shared/api-paths";
import { Y_MAP_ANNOTATIONS } from "../../../shared/constants";
import type { HighlightColor, TandemNotification } from "../../../shared/types";
import { generateNotificationId } from "../../../shared/utils";
import type { OpenTab } from "../../types";
import { API_BASE } from "../../utils/fileUpload";
import type { Decline, RemoveHighlights } from "./highlight-toggle";

/**
 * The highlight toggle-off and eraser's remover (#2553). The browser never
 * deletes from `Y_MAP_ANNOTATIONS`: a browser delete that loses to a concurrent
 * server write leaves no trace the server's write arbiter can see. So it asks
 * `POST /api/remove-annotation` with `highlightToggle: true`, and the server
 * deletes.
 */

/** The slice of a Hocuspocus provider that reports its unacknowledged updates. */
interface SyncState {
  unsyncedChanges: number;
  on(event: "unsyncedChanges", fn: (data: { number: number }) => void): unknown;
  off(event: "unsyncedChanges", fn: (data: { number: number }) => void): unknown;
}

/** How long a removal waits for this window's updates before asking anyway. */
const SYNC_WAIT_MS = 5000;

/**
 * How long an `absent` answer waits for the record to leave this window before
 * asking again: a delete made elsewhere (Claude, another window) can reach the
 * server before it reaches here.
 */
const ABSENT_SETTLE_MS = 1000;

/** How long one removal request may take before its outcome counts as unknown (and the user is told). */
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * Resolves `true` once the server has acknowledged every update this window has
 * sent, `false` after `timeoutMs`. A removal request travels over HTTP and the record it
 * names over the WebSocket, and nothing orders the two, so a toggle-off sent
 * before its highlight's add has landed would find nothing to remove.
 */
function waitForSync(provider: SyncState, timeoutMs = SYNC_WAIT_MS): Promise<boolean> {
  if (provider.unsyncedChanges === 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = (synced: boolean) => {
      clearTimeout(timer);
      provider.off("unsyncedChanges", onChange);
      resolve(synced);
    };
    const onChange = ({ number }: { number: number }) => {
      if (number === 0) done(true);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    provider.on("unsyncedChanges", onChange);
  });
}

/** Resolves `true` once `id` is not in this window's map, `false` after `timeoutMs`. */
function waitForKeyGone(ydoc: Y.Doc, id: string, timeoutMs: number): Promise<boolean> {
  const map = ydoc.getMap(Y_MAP_ANNOTATIONS);
  if (!map.has(id)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const finish = (gone: boolean) => {
      clearTimeout(timer);
      map.unobserve(onChange);
      resolve(gone);
    };
    const onChange = () => {
      if (!map.has(id)) finish(true);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    map.observe(onChange);
  });
}

interface HighlightRemovalTarget {
  documentId: string;
  ydoc: Y.Doc;
  /** Resolves `true` when every update this window sent is known to have reached the server. */
  waitForSync: () => Promise<boolean | void>;
  /**
   * Called once per kind per request: `still-present` when some highlight was
   * definitely not removed (not a quiet `changed` decline), `unknown` when some
   * request got no answer, so the highlight may or may not be gone.
   */
  onFailure?: (kind: RemovalFailure) => void;
  /** Overrides {@link ABSENT_SETTLE_MS}; for the unit spec. */
  absentSettleMs?: number;
}

export type RemovalFailure = "still-present" | "unknown";

/**
 * The server's answer. `unknown`: none (a timeout, a network error, a non-2xx).
 * `kept`: a 200 declining with a non-empty reason other than `absent` or
 * `changed` (`no-document`, or one this client does not know), which leaves
 * the record present. A 2xx with no readable `data.removed` / `data.reason`
 * is `unknown`, not `kept`.
 */
type HighlightRemoval = "removed" | "absent" | "changed" | "kept" | "unknown";

async function postHighlightRemoval(
  annotationId: string,
  documentId: string,
  expectColor: HighlightColor | undefined,
): Promise<HighlightRemoval> {
  // A hung server must not hold the highlight in flight forever, with no notice.
  // Every path with no definite answer is `unknown`: the server may have removed it.
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), REQUEST_TIMEOUT_MS);
  try {
    const resp = await fetch(`${API_BASE}${API_REMOVE_ANNOTATION}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ annotationId, documentId, highlightToggle: true, expectColor }),
      signal: abort.signal,
    });
    const body = (await resp.json().catch(() => undefined)) as
      | { data?: { removed?: unknown; reason?: unknown } }
      | undefined;
    if (!resp.ok) {
      console.error("[Tandem] Highlight removal failed:", body);
      return "unknown";
    }
    return readAnswer(body?.data);
  } catch (e) {
    console.error("[Tandem] Highlight removal failed:", e);
    return "unknown";
  } finally {
    clearTimeout(timer);
  }
}

/** A 2xx body's `data`, read: anything this client cannot read is `unknown`. */
function readAnswer(data: { removed?: unknown; reason?: unknown } | undefined): HighlightRemoval {
  if (data?.removed === true) return "removed";
  const reason = data?.reason;
  if (data?.removed !== false || typeof reason !== "string" || reason === "") {
    console.error("[Tandem] Highlight removal answer unreadable:", data);
    return "unknown";
  }
  return reason === "absent" || reason === "changed" ? reason : "kept";
}

/**
 * One id, after the batch's first sync wait (`firstSync`). `absent` is a delete that already
 * happened when the record leaves this window within the settle wait; while
 * this window still holds it, wait for sync and ask once more (this window's
 * add may not have landed). Absent again after a sync the provider confirmed:
 * the server lacks it, so it is removed and sync will clear the local copy.
 * Absent again without that confirmation: `kept` (still here), and reported.
 * `changed` after a sync the provider did not confirm is `unknown`: the
 * mismatch may be this window's own recolor, not yet on the server.
 */
async function removeOneHighlight(
  target: HighlightRemovalTarget,
  id: string,
  expectColor: HighlightColor | undefined,
  firstSync: boolean | void,
): Promise<"removed" | Decline> {
  const settleMs = target.absentSettleMs ?? ABSENT_SETTLE_MS;
  let synced = firstSync;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) synced = await target.waitForSync();
    const outcome = await postHighlightRemoval(id, target.documentId, expectColor);
    if (outcome === "changed" && synced !== true) return "unknown";
    if (outcome !== "absent") return outcome;
    if (await waitForKeyGone(target.ydoc, id, settleMs)) return "removed";
  }
  if (synced === true) return "removed";
  console.error(`[Tandem] Highlight ${id} is in this window but not on the server; not removed`);
  return "kept";
}

/**
 * The remover bound to one tab: the same document id, Y.Doc and provider, so
 * a tab switch mid-click cannot aim a removal at another document. Waits for
 * sync once per request, then asks for every id at once. Resolves to the ids
 * the server did NOT remove, with why. A `changed` decline after a confirmed
 * sync is quiet: the user sees the record changed elsewhere.
 */
export function highlightRemover(target: HighlightRemovalTarget): RemoveHighlights {
  const removeHighlights: RemoveHighlights = async (ids, expectColor) => {
    const firstSync = await target.waitForSync();
    const outcomes = await Promise.all(
      ids.map((id) => removeOneHighlight(target, id, expectColor, firstSync)),
    );
    if (outcomes.includes("kept")) target.onFailure?.("still-present");
    if (outcomes.includes("unknown")) target.onFailure?.("unknown");
    const declined: Record<string, Decline> = {};
    ids.forEach((id, i) => {
      const outcome = outcomes[i];
      if (outcome !== "removed") declined[id] = outcome;
    });
    return declined;
  };
  removeHighlights.reportUnconfirmed = () => target.onFailure?.("unknown");
  return removeHighlights;
}

/**
 * The failure notice. `still-present`: the highlight stays, which is what the
 * user must be told. `unknown`: no answer, so it must not claim either way.
 */
function highlightRemovalFailedNotification(kind: RemovalFailure): TandemNotification {
  const stillPresent = kind === "still-present";
  return {
    id: generateNotificationId(),
    type: "annotation-error",
    severity: "error",
    message: stillPresent
      ? "A highlight could not be removed and is still in the document."
      : "A highlight may not have been removed. Check the document and try again.",
    dedupKey: stillPresent ? "highlight-remove-failed" : "highlight-remove-uncertain",
    timestamp: Date.now(),
  };
}

/**
 * The active tab's remover, or null with no tab (the toolbars then do nothing,
 * as with a null `ydoc`). Built from the same tab as the `ydoc` the toolbars
 * receive, so the id, the doc and the provider never belong to different tabs.
 */
export function highlightRemoverForTab(
  tab: Pick<OpenTab, "id" | "ydoc" | "provider"> | undefined,
  notify: (n: TandemNotification) => void,
): RemoveHighlights | null {
  if (!tab) return null;
  return highlightRemover({
    documentId: tab.id,
    ydoc: tab.ydoc,
    waitForSync: () => waitForSync(tab.provider),
    onFailure: (kind) => notify(highlightRemovalFailedNotification(kind)),
  });
}
