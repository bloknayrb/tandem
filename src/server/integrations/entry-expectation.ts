/**
 * What this build would write, for `shared/integrations/entry-currency.ts`'s
 * evaluator (#1610). `tandem doctor` imports this lazily, and only for an entry
 * whose answer depends on it.
 */

import type { EntryExpectation } from "../../shared/integrations/entry-currency.js";
import { claudeCodeBridgeVerdict, MCP_URL, STDIO_BRIDGE_DIST } from "./apply.js";
import { resolveNodeBinary } from "./node-binary.js";
import { CLI_VERSION, stdioTierFor } from "./stdio-entry-facts.js";

/**
 * Never probes: the verdict reads the last probe's cache (Bryan, 2026-11-06),
 * `resolveNodeBinary` reads `process.execPath`, and the tier is one `existsSync`.
 */
export function currentEntryExpectation(): EntryExpectation {
  return {
    mcpBase: MCP_URL,
    claudeCodeBridgeWritable: claudeCodeBridgeVerdict() === "bridge",
    desktopStdio: stdioTierFor(resolveNodeBinary(), STDIO_BRIDGE_DIST),
    npxSpecVersion: CLI_VERSION,
  };
}
