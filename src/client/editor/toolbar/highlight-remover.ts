import type * as Y from "yjs";
import { API_REMOVE_ANNOTATION } from "../../../shared/api-paths";
import { Y_MAP_ANNOTATIONS } from "../../../shared/constants";
import type { HighlightColor, TandemNotification } from "../../../shared/types";
import { generateNotificationId } from "../../../shared/utils";
import type { OpenTab } from "../../types";
import { API_BASE } from "../../utils/fileUpload";
import type { RemoveHighlights } from "./highlight-toggle";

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

/**
 * Resolves once the server has acknowledged every update this window has sent
 * (or after `timeoutMs`). A removal request travels over HTTP and the record it
 * names over the WebSocket, and nothing orders the two, so a toggle-off sent
 * before its highlight's add has landed would find nothing to remove.
 */
function waitForSync(provider: SyncState, timeoutMs = SYNC_WAIT_MS): Promise<void> {
  if (provider.unsyncedChanges === 0) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      provider.off("unsyncedChanges", onChange);
      resolve();
    };
    const onChange = ({ number }: { number: number }) => {
      if (number === 0) done();
    };
    const timer = setTimeout(done, timeoutMs);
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
  waitForSync: () => Promise<void>;
  /** Called once per request in which some highlight could not be removed (not a quiet decline). */
  onFailure?: () => void;
  /** Overrides {@link ABSENT_SETTLE_MS}; for the unit spec. */
  absentSettleMs?: number;
}

type HighlightRemoval = "removed" | "absent" | "changed" | "no-document" | "failed";

async function postHighlightRemoval(
  annotationId: string,
  documentId: string,
  expectColor: HighlightColor | undefined,
): Promise<HighlightRemoval> {
  try {
    const resp = await fetch(`${API_BASE}${API_REMOVE_ANNOTATION}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ annotationId, documentId, highlightToggle: true, expectColor }),
    });
    const body = (await resp.json().catch(() => ({}))) as {
      data?: { removed?: boolean; reason?: HighlightRemoval };
    };
    if (!resp.ok) {
      console.error("[Tandem] Highlight removal failed:", body);
      return "failed";
    }
    return body.data?.removed ? "removed" : (body.data?.reason ?? "failed");
  } catch (e) {
    console.error("[Tandem] Highlight removal failed:", e);
    return "failed";
  }
}

/**
 * One id, after the batch's first sync wait. `absent` is a delete that already
 * happened when the record leaves this window within the settle wait; while
 * this window still holds it, wait for sync and ask once more (this window's
 * add may not have landed). Still absent and still held after that: reported.
 */
async function removeOneHighlight(
  target: HighlightRemovalTarget,
  id: string,
  expectColor: HighlightColor | undefined,
): Promise<"removed" | "kept" | "failed"> {
  const settleMs = target.absentSettleMs ?? ABSENT_SETTLE_MS;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await target.waitForSync();
    const outcome = await postHighlightRemoval(id, target.documentId, expectColor);
    if (outcome === "removed") return "removed";
    if (outcome === "failed") return "failed";
    if (outcome !== "absent") return "kept";
    if (await waitForKeyGone(target.ydoc, id, settleMs)) return "removed";
  }
  console.error(`[Tandem] Highlight ${id} is in this window but not on the server; not removed`);
  return "failed";
}

/**
 * The remover bound to one tab: the same document id, Y.Doc and provider, so
 * a tab switch mid-click cannot aim a removal at another document. Waits for
 * sync once per request, then asks for every id at once. Resolves to the ids
 * the server did NOT remove.
 */
export function highlightRemover(target: HighlightRemovalTarget): RemoveHighlights {
  return async (ids, expectColor) => {
    await target.waitForSync();
    const outcomes = await Promise.all(
      ids.map((id) => removeOneHighlight(target, id, expectColor)),
    );
    if (outcomes.includes("failed")) target.onFailure?.();
    return ids.filter((_, i) => outcomes[i] !== "removed");
  };
}

/** The failure notice: the highlight stays, which is what the user must be told. */
function highlightRemovalFailedNotification(): TandemNotification {
  return {
    id: generateNotificationId(),
    type: "annotation-error",
    severity: "error",
    message: "A highlight could not be removed and is still in the document.",
    dedupKey: "highlight-remove-failed",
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
    onFailure: () => notify(highlightRemovalFailedNotification()),
  });
}
