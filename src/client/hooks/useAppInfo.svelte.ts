import type { AppInfoData } from "../types.js";
import { _resetAppInfoCache, fetchAppInfo } from "./useAppInfo.js";

// Re-export for tests
export { _resetAppInfoCache };

export interface AppInfoState {
  readonly info: AppInfoData | null;
  readonly loading: boolean;
}

const READ_TIMEOUT_MS = 3_000;
const RETRY_MS = 2_000;

/**
 * Svelte 5 port of `useAppInfo`.
 *
 * Fetches app metadata from GET /api/info each time `open` transitions to
 * true. The result is cached at module scope so repeated Settings-modal
 * opens after the first are instant.
 *
 * A read that gets no answer is tried again while `open` holds: the desktop
 * window opens before its server is up, so Settings opened early would otherwise
 * keep saying that the details can't be read. An error answer is final.
 *
 * Accepts a getter for `open` so callers with `$state` values propagate
 * reactively.
 */
export function createAppInfo(getOpen: () => boolean): AppInfoState {
  // Import module-level cache directly from the React version
  // to share the same cache across both versions.
  let info = $state<AppInfoData | null>(null);
  let loading = $state(false);

  // Derived so the effect re-runs when `open` changes, not whenever the object
  // the caller reads it from is rebuilt.
  const open = $derived(getOpen());
  $effect(() => {
    if (!open) return;

    let cancelled = false;
    let warned = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController;

    async function read(): Promise<void> {
      controller = new AbortController();
      const { signal } = controller;
      const timeout = setTimeout(() => controller.abort(), READ_TIMEOUT_MS);
      try {
        const data = await fetchAppInfo(signal);
        if (!cancelled) info = data;
      } catch (err: unknown) {
        if (cancelled) return;
        if (!warned && err instanceof Error && err.name !== "AbortError") {
          warned = true;
          console.warn("[useAppInfo] failed to load /api/info:", err);
        }
        // `fetch` rejects with a TypeError when nothing answers.
        const unanswered =
          err instanceof TypeError || (err instanceof Error && err.name === "AbortError");
        if (unanswered) retry = setTimeout(() => void read(), RETRY_MS);
      } finally {
        clearTimeout(timeout);
        // Not set again by a retry, so the "couldn't read" text doesn't flicker.
        if (!cancelled) loading = false;
      }
    }

    loading = true;
    void read();

    return () => {
      cancelled = true;
      clearTimeout(retry);
      controller.abort();
    };
  });

  return {
    get info() {
      return info;
    },
    get loading() {
      return loading;
    },
  };
}
