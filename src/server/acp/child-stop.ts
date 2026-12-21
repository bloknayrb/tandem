import type { ChildProcess } from "node:child_process";

const GRACEFUL_EOF_MS = 1_500;
const GRACEFUL_TERM_MS = 3_500;

/**
 * Gracefully stop a spawned ACP child process (reaper + OpenCode):
 * close stdin (EOF) -> SIGTERM after 1.5s -> SIGKILL after 5s total.
 */
export function gracefulStopAcpChild(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    const onStdinError = (): void => {};
    const done = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(termTimer);
      clearTimeout(killTimer);
      proc.stdin?.off("error", onStdinError);
      resolve();
    };
    proc.once("exit", done);
    if (proc.stdin) {
      proc.stdin.on("error", onStdinError);
      try {
        proc.stdin.end();
      } catch {
        // ignore already closed stdin
      }
    }
    const termTimer = setTimeout(() => {
      try {
        proc.kill("SIGTERM");
      } catch {
        done();
      }
    }, GRACEFUL_EOF_MS);
    const killTimer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      done();
    }, GRACEFUL_EOF_MS + GRACEFUL_TERM_MS);
    termTimer.unref?.();
    killTimer.unref?.();
  });
}
