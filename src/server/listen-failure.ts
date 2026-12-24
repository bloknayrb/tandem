import { writeSync } from "node:fs";
import { isShuttingDown } from "./shutdown-state.js";

/**
 * The plain message for a port Tandem could not take, or `null` when `err` is
 * anything else. Node marks a failed bind with `syscall: "listen"` and the port.
 */
export function portFailureMessage(err: unknown): string | null {
  if (!(err instanceof Error)) return null;
  const { syscall, port, code } = err as NodeJS.ErrnoException & { port?: unknown };
  if (syscall !== "listen" || typeof port !== "number") return null;
  const why =
    code === "EADDRINUSE"
      ? `port ${port} is still in use. Close the program using it and start Tandem again`
      : `this computer did not let it use port ${port} (${code ?? err.message}). ` +
        `The system may have reserved the port. Restarting the computer can free it`;
  return (
    `[Tandem] Tandem could not start: ${why}, or run Tandem on different ports: ` +
    `see "Port already in use" in docs/troubleshooting.md ` +
    `(TANDEM_PORT, TANDEM_MCP_PORT and TANDEM_URL all have to match).`
  );
}

/**
 * End the process because start-up failed. A busy port is the user's to fix,
 * so it gets one plain line instead of a stack trace, and no crash report.
 *
 * Exits without the graceful shutdown, so nothing is saved. In stdio mode that
 * is the point: the port is usually held by another Tandem using the same
 * app-data directory, and saving would replace that one's chat and sessions.
 *
 * A shutdown already under way is left to finish: it may still be writing the
 * user's documents, and it ends the process itself.
 */
export function exitOnStartupFailure(err: unknown): void {
  if (isShuttingDown()) {
    console.error("[Tandem] Start-up failed during shutdown (ignored):", err);
    return;
  }
  const message = portFailureMessage(err);
  if (message === null) console.error("[Tandem] Fatal error:", err);
  else printLine(message);
  process.exit(1);
}

/** Synchronous: on a Windows terminal stderr is async, and `exit` can drop the line. */
function printLine(message: string): void {
  try {
    writeSync(2, `${message}\n`);
  } catch {
    console.error(message);
  }
}
