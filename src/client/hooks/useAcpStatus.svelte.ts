import {
  ACP_ENABLED,
  type AcpSettingsPatch,
  type AcpStatusResponse,
  API_ACP_CANCEL,
  API_ACP_MANAGED_AGENT,
  API_ACP_RELAUNCH,
  API_ACP_SETTINGS,
  API_ACP_START,
  API_ACP_STATUS,
  API_ACP_STOP,
  API_ACP_WORKING_DIRECTORY,
  type ManagedAgentKind,
} from "../../shared/acp/contract";
import { desktopAcpAuthHeaders } from "../utils/desktop-acp-token";
import { API_BASE } from "../utils/fileUpload";

/**
 * Reactive store for managed ACP agent status & actions (OpenCode v1, ADR-060).
 *
 * Dark-flag invariant: when `ACP_ENABLED` is false, performs ZERO network
 * requests, starts ZERO timers, and always reports `status = null` and
 * `isOpencodeActive = false`.
 */

const DEFAULT_POLL_MS = 4_000;

export interface AcpStatusStore {
  readonly status: AcpStatusResponse | null;
  readonly isOpencodeActive: boolean;
  readonly loading: boolean;
  readonly error: string | null;
  refresh(): Promise<AcpStatusResponse | null>;
  start(): Promise<AcpStatusResponse | null>;
  stop(): Promise<boolean>;
  relaunch(): Promise<AcpStatusResponse | null>;
  cancelTurn(): Promise<boolean>;
  setManagedAgent(agent: ManagedAgentKind): Promise<boolean>;
  updateSettings(patch: AcpSettingsPatch): Promise<boolean>;
  setWorkingDirectory(workingDirectory: string | null): Promise<{ ok: boolean; error?: string }>;
  destroy(): void;
}

export function createAcpStatusStore(opts?: {
  enabled?: boolean;
  pollMs?: number;
  getActive?: () => boolean;
}): AcpStatusStore {
  const isEnabled = opts?.enabled ?? ACP_ENABLED;
  const pollMs = opts?.pollMs ?? DEFAULT_POLL_MS;
  const getActive = opts?.getActive ?? (() => true);

  let status = $state<AcpStatusResponse | null>(null);
  let loading = $state(false);
  let error = $state<string | null>(null);
  let destroyed = false;
  let seq = 0;
  let pollTimer: ReturnType<typeof setInterval> | null = null;

  async function postJson<T>(
    urlPath: string,
    body?: unknown,
  ): Promise<{ ok: true; data: T } | { ok: false; status: number; message: string }> {
    if (!isEnabled || destroyed) {
      return { ok: false, status: 404, message: "ACP is disabled" };
    }
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        ...(await desktopAcpAuthHeaders()),
      };
      const res = await fetch(`${API_BASE}${urlPath}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body ?? {}),
      });
      const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok) {
        const msg =
          typeof data?.message === "string" ? data.message : `Request failed (HTTP ${res.status})`;
        return { ok: false, status: res.status, message: msg };
      }
      return { ok: true, data: data as T };
    } catch (err) {
      return {
        ok: false,
        status: 0,
        message: err instanceof Error ? err.message : "Network error",
      };
    }
  }

  async function refresh(): Promise<AcpStatusResponse | null> {
    if (!isEnabled || destroyed || !getActive()) return null;
    const mySeq = ++seq;
    const superseded = () => destroyed || mySeq !== seq;
    loading = true;
    try {
      const res = await fetch(`${API_BASE}${API_ACP_STATUS}`);
      if (superseded()) return null;
      if (!res.ok) {
        if (res.status === 404) {
          status = null;
          error = null;
        }
        return null;
      }
      const next = (await res.json()) as AcpStatusResponse;
      if (superseded()) return null;
      status = next;
      error = null;
      return next;
    } catch (err) {
      if (!superseded()) {
        error = err instanceof Error ? err.message : "Unable to reach ACP status";
      }
      return null;
    } finally {
      if (!superseded()) loading = false;
    }
  }

  async function start(): Promise<AcpStatusResponse | null> {
    const res = await postJson<AcpStatusResponse>(API_ACP_START);
    if (destroyed) return null;
    if (res.ok) {
      status = res.data;
      error = null;
      return res.data;
    }
    error = res.message;
    return null;
  }

  async function stop(): Promise<boolean> {
    const res = await postJson<{ ok: boolean }>(API_ACP_STOP);
    if (destroyed) return false;
    if (res.ok) {
      await refresh();
      return true;
    }
    error = res.message;
    return false;
  }

  async function relaunch(): Promise<AcpStatusResponse | null> {
    const res = await postJson<AcpStatusResponse>(API_ACP_RELAUNCH);
    if (destroyed) return null;
    if (res.ok) {
      status = res.data;
      error = null;
      return res.data;
    }
    error = res.message;
    return null;
  }

  async function cancelTurn(): Promise<boolean> {
    const res = await postJson<{ cancelled: boolean }>(API_ACP_CANCEL);
    if (destroyed) return false;
    if (res.ok) {
      await refresh();
      return true;
    }
    error = res.message;
    return false;
  }

  async function setManagedAgent(agent: ManagedAgentKind): Promise<boolean> {
    const res = await postJson<{ agent: ManagedAgentKind }>(API_ACP_MANAGED_AGENT, { agent });
    if (destroyed) return false;
    if (res.ok) {
      await refresh();
      return true;
    }
    error = res.message;
    return false;
  }

  async function updateSettings(patch: AcpSettingsPatch): Promise<boolean> {
    const res = await postJson(API_ACP_SETTINGS, patch);
    if (destroyed) return false;
    if (res.ok) {
      await refresh();
      return true;
    }
    error = res.message;
    return false;
  }

  async function setWorkingDirectory(
    workingDirectory: string | null,
  ): Promise<{ ok: boolean; error?: string }> {
    const res = await postJson(API_ACP_WORKING_DIRECTORY, { workingDirectory });
    if (destroyed) return { ok: false, error: "Destroyed" };
    if (res.ok) {
      await refresh();
      return { ok: true };
    }
    error = res.message;
    return { ok: false, error: res.message };
  }

  if (isEnabled && pollMs > 0 && typeof window !== "undefined") {
    void refresh();
    pollTimer = setInterval(() => {
      if (getActive()) void refresh();
    }, pollMs);
  }

  function destroy(): void {
    destroyed = true;
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  return {
    get status() {
      return status;
    },
    get isOpencodeActive() {
      return isEnabled && status !== null && status.enabled && status.managedAgent === "opencode";
    },
    get loading() {
      return loading;
    },
    get error() {
      return error;
    },
    refresh,
    start,
    stop,
    relaunch,
    cancelTurn,
    setManagedAgent,
    updateSettings,
    setWorkingDirectory,
    destroy,
  };
}
