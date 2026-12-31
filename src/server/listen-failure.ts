import { writeSync } from "node:fs";
import { inspect } from "node:util";
import { noteFatalError } from "./documents/just-opened.js";
import { redactOwnerHandles } from "./log-redact.js";
import { OwnershipWiringError } from "./ownership/seams.js";
import { type PortHolder, portHeldLines } from "./port-reclaim.js";
import { isShuttingDown } from "./shutdown-state.js";

/**
 * The plain message for a port Tandem could not take, or `null` when `err` is
 * anything else. Node marks a failed bind with `syscall: "listen"` and the port.
 */
export function portFailureMessage(
  err: unknown,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (!(err instanceof Error)) return null;
  const { syscall, port, code } = err as NodeJS.ErrnoException & { port?: unknown };
  if (syscall !== "listen" || typeof port !== "number") return null;
  let why = `this computer did not let it use port ${port} (${code ?? err.message}). Fix that`;
  if (code === "EADDRINUSE") {
    why =
      `port ${port} is still in use. If another Tandem is using it, use that one. ` +
      `Otherwise close the program using it and start Tandem again`;
  } else if (code === "EACCES" && platform === "win32") {
    why =
      `Windows did not let it use port ${port} (EACCES), which usually means Windows ` +
      `has reserved it. Restart the computer`;
  }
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
 * Any other start-up error ends a stdio process too: without the WebSocket no
 * editor window can show what the AI is changing. It also counts against the
 * files start-up reopened, except a wiring error: that one is the build's.
 *
 * A shutdown already under way is left to finish: it may still be writing the
 * user's documents, and it ends the process itself.
 */
export function exitOnStartupFailure(err: unknown): void {
  if (isShuttingDown()) {
    console.error("[Tandem] Start-up failed during shutdown (ignored):", err);
    return;
  }
  const portMessage = portFailureMessage(err);
  // Anything but a taken port or a build's own wiring fault may be the doing
  // of a file startup reopened.
  if (portMessage === null && !(err instanceof OwnershipWiringError)) noteFatalError();
  printLine(portMessage ?? `[Tandem] Fatal error: ${inspect(err)}`);
  process.exit(1);
}

/**
 * End a start whose ports another program holds. Like `exitOnStartupFailure`,
 * a shutdown already under way is left to finish.
 */
export function exitOnHeldPorts(holders: readonly PortHolder[]): void {
  if (isShuttingDown()) return;
  for (const line of portHeldLines(holders)) printLine(line);
  process.exit(1);
}

/**
 * Synchronous: on a Windows terminal stderr is async, and `exit` can drop the
 * line. It goes past the console's redaction, so it redacts for itself.
 */
function printLine(message: string): void {
  try {
    writeSync(2, `${redactOwnerHandles(message)}\n`);
  } catch {
    console.error(message);
  }
}
