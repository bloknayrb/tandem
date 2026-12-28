import {
  ACP_AGENT_NAMES,
  ACP_ENABLED,
  type AcpAgentKind,
  type AcpPermissionRequestView,
  type AcpPermissionsListResponse,
  API_ACP_PERMISSIONS_DECIDE,
  API_ACP_PERMISSIONS_STREAM,
} from "../../shared/acp/contract";
import { permissionSummary } from "../panels/acp-permission-text";
import { desktopAcpAuthHeaders, getDesktopAcpToken } from "../utils/desktop-acp-token";
import { API_BASE } from "../utils/fileUpload";

/**
 * The managed agent's permission card, as the server streams it (ADR-060): one
 * card at a time, and how many wait behind it.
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

/** How long after the server refused the stream it is asked for again. */
export const REFUSED_RETRY_MS = 5_000;

export interface AcpPermissionsStore {
  readonly pending: AcpPermissionRequestView[];
  /** The card and those behind it. */
  readonly pendingCount: number;
  readonly waiting: number;
  readonly announcement: string;
  readonly decidingId: string | null;
  readonly error: string | null;
  connect(): Promise<void>;
  disconnect(): void;
  decide(
    requestId: string,
    outcome: "selected" | "cancelled",
    optionId?: string,
    digest?: string,
  ): Promise<{ ok: boolean; error?: string }>;
  destroy(): void;
}

export function createAcpPermissionsStore(opts: {
  enabled?: boolean;
  /** Whose cards these are, or null for none. */
  getAgent: () => AcpAgentKind | null;
}): AcpPermissionsStore {
  const isEnabled = opts.enabled ?? ACP_ENABLED;
  const { getAgent } = opts;

  let pending = $state<AcpPermissionRequestView[]>([]);
  let waiting = $state(0);
  let announcement = $state("");
  let decidingId = $state<string | null>(null);
  let error = $state<string | null>(null);

  let destroyed = false;
  let connectSeq = 0;
  let source: EventSource | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let seenIds = new Set<string>();

  function show(next: AcpPermissionsListResponse): void {
    const cards = next.pending;
    const newlyArrived = cards.find((item) => !seenIds.has(item.requestId));
    seenIds = new Set(cards.map((item) => item.requestId));
    pending = cards;
    waiting = next.waiting ?? 0;
    const agent = getAgent();
    if (newlyArrived && agent) {
      announcement = `${ACP_AGENT_NAMES[agent]} asks for your permission: ${permissionSummary(newlyArrived)}`;
    } else if (cards.length === 0 && announcement !== "") {
      announcement = "";
    }
  }

  function disconnect(): void {
    connectSeq += 1;
    clearTimeout(retryTimer);
    if (source !== null) {
      source.close();
      source = null;
    }
    // The agent went away, and its requests with it. Kept, the unread badge
    // would go on counting them and name a null agent. A hidden tab keeps its
    // list: the same agent still holds those requests.
    if (getAgent() === null) {
      seenIds = new Set();
      pending = [];
      waiting = 0;
      announcement = "";
      error = null;
    }
  }

  /** An answer that failed for an agent now gone has nobody left to tell. */
  function report(msg: string): void {
    if (!destroyed && getAgent() !== null) error = msg;
  }

  async function connect(): Promise<void> {
    if (!isEnabled || destroyed || getAgent() === null) return;
    if (source !== null || typeof EventSource === "undefined") return;
    const mySeq = ++connectSeq;
    const token = await getDesktopAcpToken();
    if (destroyed || mySeq !== connectSeq || source !== null || getAgent() === null) return;
    const qs = token ? `?desktopToken=${encodeURIComponent(token)}` : "";
    const es = new EventSource(`${API_BASE}${API_ACP_PERMISSIONS_STREAM}${qs}`);
    source = es;

    es.addEventListener("permissions", (ev: MessageEvent) => {
      if (destroyed || source !== es) return;
      try {
        const payload = JSON.parse(String(ev.data)) as AcpPermissionsListResponse;
        if (Array.isArray(payload.pending)) {
          show(payload);
          error = null;
        }
      } catch {
        // ignore malformed frame
      }
    });

    es.onerror = () => {
      if (destroyed || source !== es) return;
      // The browser retries a dropped stream itself, but gives up for good on
      // one the server refused (too many windows, or no desktop token yet).
      if (es.readyState !== EventSource.CLOSED) return;
      disconnect();
      retryTimer = setTimeout(() => void connect(), REFUSED_RETRY_MS);
    };
  }

  async function decide(
    requestId: string,
    outcome: "selected" | "cancelled",
    optionId?: string,
    digest?: string,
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
          ...(digest !== undefined ? { digest } : {}),
        }),
      });
      if (destroyed) return { ok: false, error: "Destroyed" };
      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok) {
        const msg =
          typeof body?.message === "string"
            ? body.message
            : res.status === 404
              ? "This request was already over."
              : "Tandem could not take your answer. Try again.";
        report(msg);
        return { ok: false, error: msg };
      }
      // Dropped here too, so a second click cannot answer it again. Anything
      // behind it comes with the stream's next frame.
      show({ pending: pending.filter((item) => item.requestId !== requestId), waiting });
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Network error";
      report(msg);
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
      return pending.length + waiting;
    },
    get waiting() {
      return waiting;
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
    decide,
    destroy,
  };
}
