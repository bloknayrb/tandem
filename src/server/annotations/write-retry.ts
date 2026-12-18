/**
 * Store-level retry for annotation-envelope writes (#2623).
 *
 * `atomicWrite`'s own rename retry gives up after about 150 ms. On Windows an
 * antivirus scanner, the search indexer or a backup/sync client can hold the
 * envelope open longer than that, and the rename then fails with EPERM (or
 * EBUSY for a sharing violation). Before this module the store recorded the
 * failure and never wrote that content again unless a later edit scheduled
 * another write, so the last edit before quitting could be lost.
 *
 * Windows only: on POSIX an EPERM is a real, persistent refusal (a sticky
 * directory, another user's file), and retrying would only delay the report.
 * `EACCES` is never retried: libuv maps Windows' access-denied to EPERM and a
 * sharing violation to EBUSY, so EACCES means a real permission error.
 */

/** Waits before each retry: 3 retries, about 3 s, on top of atomicWrite's own. */
const DEFAULT_DELAYS_MS: readonly number[] = [250, 750, 2000];

let delaysMs: readonly number[] = DEFAULT_DELAYS_MS;
let enabled = process.platform === "win32";
const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
let sleep: (ms: number) => Promise<void> = realSleep;

/** True for the error codes a held file produces on Windows. */
export function isTransientWriteError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === "EPERM" || code === "EBUSY";
}

/**
 * Run `task`, and on a transient error run it again after each delay in turn.
 * Resolves `true` once `task` succeeds. Rethrows a non-transient error, or the
 * last one when the delays run out.
 *
 * `stillWanted` is asked around every wait and before the last error is
 * rethrown. Once it answers false (a newer whole-envelope write was queued
 * behind this one, or the envelope was cleared) the retry stops: with
 * `quiet` it resolves `false`, and the caller waits for the newer write rather
 * than call this one a success or a failure; otherwise it rethrows.
 */
export async function withTransientRetry(
  task: () => Promise<void>,
  stillWanted: () => boolean,
  opts: { retry: boolean; quiet: boolean },
): Promise<boolean> {
  const delays = enabled && opts.retry ? delaysMs : [];
  for (let attempt = 0; ; attempt++) {
    try {
      await task();
      return true;
    } catch (err) {
      if (delays.length === 0 || !isTransientWriteError(err)) throw err;
      const delay = delays[attempt];
      if (delay !== undefined && stillWanted()) await sleep(delay);
      if (!stillWanted()) {
        if (opts.quiet) return false;
        throw err;
      }
      if (delay === undefined) throw err;
    }
  }
}

/**
 * Tests only. Turn the retry on or off whatever the platform, and shorten its
 * waits or replace them with a promise the test releases; `undefined` restores the defaults. Reset by the store's
 * `resetForTesting`, so a shortened schedule cannot leak into the next test.
 */
export function setWriteRetryForTesting(
  options:
    | { enabled: boolean; delaysMs?: readonly number[]; sleep?: (ms: number) => Promise<void> }
    | undefined,
): void {
  enabled = options?.enabled ?? process.platform === "win32";
  delaysMs = options?.delaysMs ?? DEFAULT_DELAYS_MS;
  sleep = options?.sleep ?? realSleep;
}
