// Managed OpenCode via Agent Client Protocol (ACP, #2764, ADR-060), ships DARK.
// `__ACP_ENABLED__` is injected by tsup (see tsup.config.ts) from `ACP_ENABLED`
// in src/shared/acp/contract.ts into the server + cli bundles. The define-less
// bundles (stdio-bridge, channel, monitor) and `src/shared` never import this
// module; `tests/server/acp-module-seam.test.ts` pins that.

import { ACP_ENABLED } from "../../shared/acp/contract.js";

declare const __ACP_ENABLED__: boolean;

if (process.env.TANDEM_TAURI_SIDECAR === "1" && typeof __ACP_ENABLED__ === "undefined") {
  console.error(
    "[acp] WARNING: __ACP_ENABLED__ define missing in sidecar bundle — " +
      "the ACP flag is falling back to the TANDEM_ACP env var, or the source literal when it is unset",
  );
}

/**
 * Whether managed ACP support is enabled. The build define wins in release
 * bundles so environment variables cannot enable a dark build. Absent a define
 * (tsx dev, vitest), `TANDEM_ACP === "1"` enables it and any other set value
 * disables it; when unset, follows the `ACP_ENABLED` source literal.
 */
export function acpEnabled(): boolean {
  if (typeof __ACP_ENABLED__ !== "undefined") return __ACP_ENABLED__;
  if (process.env.TANDEM_ACP === undefined) return ACP_ENABLED;
  return process.env.TANDEM_ACP === "1";
}
