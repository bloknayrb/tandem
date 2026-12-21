import { TANDEM_DESKTOP_ACP_HEADER } from "../../shared/acp/contract";
import { isTauriRuntime } from "../cowork/cowork-helpers";

/**
 * Fetches and caches the per-launch desktop ACP shared secret from the Tauri
 * shell via IPC (ADR-060 D5). Returns null in non-Tauri browser dev/test runs,
 * where the server does not require the desktop token.
 */
let cachedToken: string | null | undefined;
let inflight: Promise<string | null> | null = null;

export async function getDesktopAcpToken(): Promise<string | null> {
  if (cachedToken !== undefined) return cachedToken;
  if (!isTauriRuntime()) {
    cachedToken = null;
    return null;
  }
  if (!inflight) {
    inflight = (async () => {
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const token = await invoke<string>("get_desktop_acp_token");
        cachedToken = typeof token === "string" && token.length > 0 ? token : null;
        return cachedToken;
      } catch {
        return null;
      } finally {
        inflight = null;
      }
    })();
  }
  return inflight;
}

/** Build the desktop ACP token header when running inside Tauri. */
export async function desktopAcpAuthHeaders(): Promise<Record<string, string>> {
  const token = await getDesktopAcpToken();
  return token ? { [TANDEM_DESKTOP_ACP_HEADER]: token } : {};
}

/** Reset cached token (test-only). */
export function resetDesktopAcpTokenCacheForTests(): void {
  cachedToken = undefined;
  inflight = null;
}
