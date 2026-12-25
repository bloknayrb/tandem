import { onDestroy } from "svelte";

import {
  API_INTEGRATIONS_OPENCODE_CLI_STATUS,
  type BareNameLaunchable,
  type OpencodeCliPresence,
  type OpencodeCliStatusResponse,
  type OpencodeNpmPackage,
} from "../../shared/integrations/contract.js";

export interface OpencodeCliStatusState {
  readonly presence: OpencodeCliPresence | null;
  readonly bareNameLaunchable: boolean | null;
  readonly unfinishedInstall: OpencodeNpmPackage | null;
  readonly loading: boolean;
  readonly error: string | null;
  refetch: () => Promise<void>;
}

/**
 * Probe the `opencode` CLI for the integration wizard (ADR-060 D4).
 * Read-only — no automatic installer route exists for OpenCode.
 */
export function createOpencodeCliStatus(
  getActive: () => boolean,
  baseUrl = "",
  fetchFn: typeof fetch = globalThis.fetch.bind(globalThis),
): OpencodeCliStatusState {
  let presence = $state<OpencodeCliPresence | null>(null);
  let bareNameLaunchable = $state<boolean | null>(null);
  let unfinishedInstall = $state<OpencodeNpmPackage | null>(null);
  let loading = $state(false);
  let error = $state<string | null>(null);

  let mounted = true;
  onDestroy(() => {
    mounted = false;
  });

  const runStatusFetch = async (isStale: () => boolean): Promise<void> => {
    try {
      const res = await fetchFn(`${baseUrl}${API_INTEGRATIONS_OPENCODE_CLI_STATUS}`);
      if (!mounted || isStale()) return;
      if (!res.ok) {
        error = `Could not check for OpenCode (status ${res.status}).`;
        return;
      }
      const body = (await res.json()) as OpencodeCliStatusResponse;
      if (!mounted || isStale()) return;
      presence = body.presence;
      bareNameLaunchable = readLaunchable(body);
      unfinishedInstall = body.unfinishedInstall ?? null;
      error = null;
    } catch (err) {
      if (!mounted || isStale()) return;
      error = err instanceof Error ? err.message : String(err);
    } finally {
      if (mounted && !isStale()) loading = false;
    }
  };

  const refetch = async (): Promise<void> => {
    if (!mounted) return;
    loading = true;
    await runStatusFetch(() => false);
  };

  $effect(() => {
    if (!getActive()) {
      loading = false;
      return;
    }
    let cancelled = false;
    loading = true;
    void runStatusFetch(() => cancelled);
    return () => {
      cancelled = true;
    };
  });

  return {
    get presence() {
      return presence;
    },
    get bareNameLaunchable() {
      return bareNameLaunchable;
    },
    get unfinishedInstall() {
      return unfinishedInstall;
    },
    get loading() {
      return loading;
    },
    get error() {
      return error;
    },
    refetch,
  };
}

function readLaunchable(body: BareNameLaunchable): boolean {
  return body.bareNameLaunchable !== false;
}
