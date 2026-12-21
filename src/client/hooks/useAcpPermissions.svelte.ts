import {
  ACP_ENABLED,
  type AcpPermissionRequestView,
  API_ACP_PERMISSIONS,
  API_ACP_PERMISSIONS_DECIDE,
  API_ACP_PERMISSIONS_STREAM,
} from "../../shared/acp/contract";
import { desktopAcpAuthHeaders, getDesktopAcpToken } from "../utils/desktop-acp-token";
import { API_BASE } from "../utils/fileUpload";

/**
 * Reactive SSE-backed permission queue store for managed ACP agents (ADR-060).
 *
 * Dark-flag invariant: when `ACP_ENABLED` is false, opens ZERO `EventSource`s,
 * makes ZERO fetches, and returns `pending = []`.
 *
 * Lifecycle invariants:
 * - Guards every async continuation with `destroyed` and monotonic `seq`.
 * - Appends `?desktopToken=...` ONLY on Tauri desktop sidecars (ADR-060 D5).
 * - Exposes a screen-reader `announcement` string for an always-mounted
 *   `<LiveRegion srOnly>` whenever a new permission card arrives.
 */

export interface AcpPermissionsStore {
  readonly pending: AcpPermissionRequestView[];
  readonly pendingCount: number;
  readonly announcement: string;
  readonly decidingId: string | null;
  readonly error: string | null;
  connect(): Promise<void>;
  disconnect(): void;
  refresh(): Promise<void>;
  decide(
    requestId: string,
    outcome: "selected" | "cancelled",
    optionId?: string,
  ): Promise<{ ok: boolean; error?: string }>;
  destroy(): void;
}

export function createAcpPermissionsStore(opts?: {
  enabled?: boolean;
  getActive?: () => boolean;
}): AcpPermissionsStore {
  const isEnabled = opts?.enabled ?? ACP_ENABLED;
  const getActive = opts?.getActive ?? (() => true);

  let pending = $state<AcpPermissionRequestView[]>([]);
  let announcement = $state("");
  let decidingId = $state<string | null>(null);
  let error = $state<string | null>(null);

  let destroyed = false;
  let refreshSeq = 0;
  let connectSeq = 0;
  let source: EventSource | null = null;
  let seenIds = new Set<string>();

  function applyPendingList(next: AcpPermissionRequestView[]): void {
    const newlyArrived = next.filter((item) => !seenIds.has(item.requestId));
    seenIds = new Set(next.map((item) => item.requestId));
    pending = next;
    if (newlyArrived.length > 0) {
      const first = newlyArrived[0];
      announcement = `OpenCode permission requested: ${first.title}`;
    } else if (next.length === 0 && announcement !== "") {
      announcement = "";
    }
  }

  function disconnect(): void {
    connectSeq += 1;
    if (source !== null) {
      source.close();
      source = null;
    }
  }

  async function refresh(): Promise<void> {
    if (!isEnabled || destroyed || !getActive()) return;
    const mySeq = ++refreshSeq;
    try {
      const res = await fetch(`${API_BASE}${API_ACP_PERMISSIONS}`, {
        headers: await desktopAcpAuthHeaders(),
      });
      if (destroyed || mySeq !== refreshSeq) return;
      if (!res.ok) return;
      const body = (await res.json()) as { pending?: AcpPermissionRequestView[] };
      if (destroyed || mySeq !== refreshSeq) return;
      if (Array.isArray(body.pending)) applyPendingList(body.pending);
    } catch {
      // transient network error; SSE will reconcile
    }
  }

  async function connect(): Promise<void> {
    if (!isEnabled || destroyed || !getActive()) return;
    if (source !== null || typeof EventSource === "undefined") return;
    const mySeq = ++connectSeq;
    const token = await getDesktopAcpToken();
    if (destroyed || mySeq !== connectSeq || source !== null || !getActive()) return;
    const qs = token ? `?desktopToken=${encodeURIComponent(token)}` : "";
    const es = new EventSource(`${API_BASE}${API_ACP_PERMISSIONS_STREAM}${qs}`);
    source = es;

    es.addEventListener("permissions", (ev: MessageEvent) => {
      if (destroyed || source !== es) return;
      try {
        const payload = JSON.parse(String(ev.data)) as { pending?: AcpPermissionRequestView[] };
        if (Array.isArray(payload.pending)) {
          applyPendingList(payload.pending);
          error = null;
        }
      } catch {
        // ignore malformed frame
      }
    });

    es.onerror = () => {
      if (destroyed || source !== es) return;
      // EventSource automatically retries; keep existing state intact.
    };
  }

  async function decide(
    requestId: string,
    outcome: "selected" | "cancelled",
    optionId?: string,
  ): Promise<{ ok: boolean; error?: string }> {
    if (!isEnabled || destroyed) return { ok: false, error: "ACP is disabled" };
    decidingId = requestId;
    error = null;
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        ...(await desktopAcpAuthHeaders()),
      };
      const res = await fetch(`${API_BASE}${API_ACP_PERMISSIONS_DECIDE}`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          requestId,
          outcome,
          ...(optionId !== undefined ? { optionId } : {}),
        }),
      });
      if (destroyed) return { ok: false, error: "Destroyed" };
      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok) {
        const msg =
          typeof body?.message === "string"
            ? body.message
            : `Permission decision failed (HTTP ${res.status})`;
        error = msg;
        return { ok: false, error: msg };
      }
      // Optimistically drop resolved card so double-clicks cannot replay
      applyPendingList(pending.filter((item) => item.requestId !== requestId));
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Network error";
      if (!destroyed) error = msg;
      return { ok: false, error: msg };
    } finally {
      if (!destroyed && decidingId === requestId) decidingId = null;
    }
  }

  function destroy(): void {
    destroyed = true;
    disconnect();
  }

  return {
    get pending() {
      return pending;
    },
    get pendingCount() {
      return pending.length;
    },
    get announcement() {
      return announcement;
    },
    get decidingId() {
      return decidingId;
    },
    get error() {
      return error;
    },
    connect,
    disconnect,
    refresh,
    decide,
    destroy,
  };
}
