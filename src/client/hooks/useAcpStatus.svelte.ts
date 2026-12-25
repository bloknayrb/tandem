import {
  ACP_ENABLED,
  type AcpAgentKind,
  type AcpSettingsPatch,
  type AcpStatusResponse,
  API_ACP_CANCEL,
  API_ACP_MANAGED_AGENT,
  API_ACP_RELAUNCH,
  API_ACP_SETTINGS,
  API_ACP_START,
  API_ACP_STATUS,
  API_ACP_STOP,
  isAcpAgentKind,
  type ManagedAgentKind,
} from "../../shared/acp/contract";
import { desktopAcpAuthHeaders } from "../utils/desktop-acp-token";
import { API_BASE } from "../utils/fileUpload";

/**
 * Reactive store for managed ACP agent status & actions (OpenCode or Codex, ADR-060).
 *
 * Dark-flag invariant: when `ACP_ENABLED` is false, performs ZERO network
 * requests, starts ZERO timers, and always reports `status = null` and
 * `activeAgent = null`.
 */

const DEFAULT_POLL_MS = 4_000;

/** While Claude is the chosen agent, only a choice made in another window can
 *  change anything here, so most polls are skipped. */
const IDLE_POLLS_SKIPPED = 7;

/** Every store in this window. Settings has one of its own, and what is chosen
 *  there must show at once everywhere else. */
const stores = new Set<() => Promise<unknown>>();

export interface AcpStatusStore {
  readonly status: AcpStatusResponse | null;
  /** The agent other than Claude that Tandem runs, or null. */
  readonly activeAgent: AcpAgentKind | null;
  readonly loading: boolean;
  readonly error: string | null;
  /** Whether `error` is why an action failed, and not a failed read. */
  readonly actionFailed: boolean;
  /** This server has no such setting (404), which is not a failure to read it. */
  readonly unavailable: boolean;
  refresh(): Promise<AcpStatusResponse | null>;
  start(): Promise<AcpStatusResponse | null>;
  stop(): Promise<boolean>;
  relaunch(): Promise<AcpStatusResponse | null>;
  cancelTurn(): Promise<boolean>;
  setManagedAgent(agent: ManagedAgentKind): Promise<boolean>;
  updateSettings(patch: AcpSettingsPatch): Promise<boolean>;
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
  // An action that failed says more than a read that failed after it.
  let actionError = $state<string | null>(null);
  let readError = $state<string | null>(null);
  let unavailable = $state(false);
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
      const res = await fetch(`${API_BASE}${API_ACP_STATUS}`, {
        headers: await desktopAcpAuthHeaders(),
      });
      if (superseded()) return null;
      if (!res.ok) {
        unavailable = res.status === 404;
        if (unavailable) {
          status = null;
          actionError = null;
          readError = null;
        } else {
          readError = `Tandem couldn't read which assistant it runs (HTTP ${res.status}).`;
        }
        return null;
      }
      const next = (await res.json()) as AcpStatusResponse;
      if (superseded()) return null;
      // A new object would re-run everything that reads it, on every poll.
      if (JSON.stringify(next) !== JSON.stringify(status)) status = next;
      unavailable = false;
      actionError = null;
      readError = null;
      return next;
    } catch (err) {
      if (!superseded()) {
        readError = err instanceof Error ? err.message : "Unable to reach ACP status";
      }
      return null;
    } finally {
      if (!superseded()) loading = false;
    }
  }

  async function run(path: string): Promise<AcpStatusResponse | null> {
    const res = await postJson<AcpStatusResponse>(path);
    if (destroyed) return null;
    if (res.ok) {
      status = res.data;
      actionError = null;
      readError = null;
      return res.data;
    }
    actionError = res.message;
    return null;
  }

  /** Post, then read the status back. */
  async function change(path: string, body?: unknown): Promise<boolean> {
    const res = await postJson(path, body);
    if (destroyed) return false;
    if (res.ok) {
      actionError = null;
      await Promise.all([...stores].map((read) => read()));
      return true;
    }
    actionError = res.message;
    return false;
  }

  if (isEnabled && pollMs > 0 && typeof window !== "undefined") {
    void refresh();
    let skipped = 0;
    pollTimer = setInterval(() => {
      if (!getActive()) return;
      const idle = status !== null && !isAcpAgentKind(status.managedAgent);
      if (idle && skipped < IDLE_POLLS_SKIPPED) {
        skipped += 1;
        return;
      }
      skipped = 0;
      void refresh();
    }, pollMs);
  }

  if (isEnabled) stores.add(refresh);

  function destroy(): void {
    destroyed = true;
    stores.delete(refresh);
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  return {
    get status() {
      return status;
    },
    get activeAgent() {
      if (!isEnabled || !status?.enabled) return null;
      return isAcpAgentKind(status.managedAgent) ? status.managedAgent : null;
    },
    get loading() {
      return loading;
    },
    get error() {
      return actionError ?? readError;
    },
    get actionFailed() {
      return actionError !== null;
    },
    get unavailable() {
      return unavailable;
    },
    refresh,
    start: () => run(API_ACP_START),
    stop: () => change(API_ACP_STOP),
    relaunch: () => run(API_ACP_RELAUNCH),
    cancelTurn: () => change(API_ACP_CANCEL),
    setManagedAgent: (agent) => change(API_ACP_MANAGED_AGENT, { agent }),
    updateSettings: (patch) => change(API_ACP_SETTINGS, patch),
    destroy,
  };
}
