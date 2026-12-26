import type { CompleteHocuspocusProviderWebsocketConfiguration } from "@hocuspocus/provider";
import type { SidecarRetryStrategy } from "./useTandemSettings";

/**
 * Map a user-chosen reconnect strategy onto @hocuspocus/provider's
 * websocket backoff knobs. Both strategies keep `maxAttempts: 0` (unlimited) —
 * auto-reconnect must NEVER be disabled, because the stale-tab generation-gate
 * recovery depends on a rejected provider eventually reconnecting and re-sending
 * Auth to trigger `authenticationFailed → scheduleRebuild`. The strategy only
 * changes the backoff *timing*:
 *   - "exponential": mirrors the provider defaults (1s → 30s, factor 2, jitter).
 *   - "constant-2s": a flat 2s retry (factor 1, no jitter).
 * The provider passes them on to the websocket it creates for its `url`.
 * NOTE: this assumes each provider owns its own socket (current design — a bare
 * `url` per provider). If a shared `websocketProvider` is ever introduced, this
 * per-construction config would be silently ignored.
 */
type ReconnectBackoff = Pick<
  CompleteHocuspocusProviderWebsocketConfiguration,
  "delay" | "factor" | "maxAttempts" | "minDelay" | "maxDelay" | "jitter"
>;
export function backoffOptionsFor(strategy: SidecarRetryStrategy): ReconnectBackoff {
  if (strategy === "constant-2s") {
    return {
      delay: 2000,
      factor: 1,
      maxAttempts: 0,
      minDelay: 2000,
      maxDelay: 2000,
      jitter: false,
    };
  }
  // "exponential" (default): provider defaults — 1s base, ×2, capped at 30s.
  return { delay: 1000, factor: 2, maxAttempts: 0, minDelay: 1000, maxDelay: 30000, jitter: true };
}
