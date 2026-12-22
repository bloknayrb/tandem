import type { ChildProcess } from "node:child_process";

/** How long each step of a stop waits before the next, harder one. */
export interface StopTimings {
  eofMs: number;
  termMs: number;
  killMs: number;
}

/** `termMs` outlasts the reaper's own `GRACE_PERIOD_SECS`: on macOS a reaper
 *  killed before it has killed its child leaves the child running. */
export const STOP_TIMINGS: StopTimings = { eofMs: 1_500, termMs: 6_000, killMs: 5_000 };

export function hasExited(proc: ChildProcess): boolean {
  return proc.exitCode !== null || proc.signalCode !== null;
}

/** Whether `proc` exits within `ms`. */
export function exitedWithin(proc: ChildProcess, ms: number): Promise<boolean> {
  if (hasExited(proc)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onExit = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      proc.off("exit", onExit);
      resolve(hasExited(proc));
    }, ms);
    proc.once("exit", onExit);
  });
}

/**
 * Stop an agent's child process (the reaper and the agent under it): close its
 * stdin, then SIGTERM, then SIGKILL. Resolves only once it is known whether it
 * exited, because two agents must never run at once.
 */
export async function stopAcpChild(
  proc: ChildProcess,
  timings: StopTimings = STOP_TIMINGS,
): Promise<boolean> {
  // A child that never started has no pid and will never emit `exit`.
  if (hasExited(proc) || proc.pid === undefined) return true;
  const ignore = (): void => {};
  proc.stdin?.on("error", ignore);
  proc.stdin?.end();
  if (await exitedWithin(proc, timings.eofMs)) return true;
  proc.kill("SIGTERM");
  if (await exitedWithin(proc, timings.termMs)) return true;
  proc.kill("SIGKILL");
  return exitedWithin(proc, timings.killMs);
}
