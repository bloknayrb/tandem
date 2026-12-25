import type { ConnectionStatus } from "../hooks/yjsSync.svelte";

/** The status bar's words for the connection to the Tandem server. */
export function connectionLabel(
  status: ConnectionStatus,
  everConnected: boolean,
  attempts: number,
  elapsedSeconds: number,
): string {
  if (status === "connected") return "Synced";
  if (status !== "connecting") return "Disconnected — check that the server is running";
  const details: string[] = [];
  if (attempts > 0) details.push(`attempt ${attempts}`);
  if (elapsedSeconds > 0) details.push(`${elapsedSeconds}s`);
  const verb = everConnected ? "Reconnecting…" : "Connecting…";
  return details.length > 0 ? `${verb} (${details.join(", ")})` : verb;
}
