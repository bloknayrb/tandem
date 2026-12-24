import type { McpSessionEntry } from "../mcp/transport-registry.js";
import { isCurrentAcpSpawn } from "./acp-handle-bind.js";
import { isSpawnLive } from "./owner-handle-bind.js";

/** Whether a connection belongs to the agent Tandem runs now, Claude or a
 *  managed one: it bound with that run's secret handle, and the run is alive. */
export function isOwnAgentConnection(
  entry: Pick<McpSessionEntry, "acpSpawn" | "boundSpawn">,
): boolean {
  return (
    (entry.acpSpawn !== undefined && isCurrentAcpSpawn(entry.acpSpawn)) ||
    (entry.boundSpawn !== undefined && isSpawnLive(entry.boundSpawn))
  );
}
