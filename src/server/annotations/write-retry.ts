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
 * `EACCES` is left to atomicWrite's own short retry: libuv maps Windows'
 * access-denied to EPERM and a sharing violation to EBUSY, so the codes a held
 * file produces are those two.
 */

import fs from "node:fs/promises";
import { isStartupRestoreInProgress } from "../startup-notices.js";

/** Waits before each retry: 3 retries, about 3 s, on top of atomicWrite's own. */
const DEFAULT_DELAYS_MS: readonly number[] = [250, 750, 2000];

let delaysMs: readonly number[] = DEFAULT_DELAYS_MS;
let enabled = process.platform === "win32";
/**
 * Ref'd on purpose: the write it delays has already been snapshotted (a timer
 * write too) or is awaited by a flush, so a natural exit waits out the ≤3 s
 * rather than drop it; `shutdown()` ends with `process.exit`, which does not.
 */
const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
let sleep: (ms: number) => Promise<void> = realSleep;

/** True for the error codes a held file produces on Windows. */
export function isTransientWriteError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === "EPERM" || code === "EBUSY";
}

/**
 * Run `task`, and on a transient error run it again after each delay in turn.
 * Rethrows a non-transient error, or the last one when the delays run out. The
 * caller runs this inside its per-doc serialized write, so a later write waits
 * behind the retry rather than racing it. `mayWait` can refuse a wait, which
 * ends the retries.
 */
export async function withTransientRetry(
  task: () => Promise<unknown>,
  mayWait: (ms: number) => boolean = () => true,
): Promise<void> {
  const delays = enabled ? delaysMs : [];
  for (let attempt = 0; ; attempt++) {
    try {
      await task();
      return;
    } catch (err) {
      const delay = delays[attempt];
      if (delay === undefined || !isTransientWriteError(err) || !mayWait(delay)) throw err;
      await sleep(delay);
    }
  }
}

/** What all opens of one session restore may wait in all; past it they try once. */
const RESTORE_WAIT_MS = 3000;
let restoreWaited = 0;

/**
 * The same, for what an open waits on. Session restore opens one tab after
 * another before the server listens, inside the desktop shell's 30 s limit, and
 * a folder nobody may read would hold up every one of them. Only the waits
 * count: slow reads that succeed must not leave a held file without a retry.
 */
export function withOpenRetry(task: () => Promise<unknown>): Promise<void> {
  return withTransientRetry(task, (ms) => {
    if (!isStartupRestoreInProgress()) return true;
    if (restoreWaited + ms > RESTORE_WAIT_MS) return false;
    restoreWaited += ms;
    return true;
  });
}

/**
 * Move an annotation file that an open can't use out of the way. Done, too, when
 * it is gone: there was none, or another load of the same file was first.
 */
export async function moveAside(from: string, to: string): Promise<void> {
  await withOpenRetry(() => fs.rename(from, to)).catch((err) => {
    if (err.code !== "ENOENT") throw err;
  });
}

/**
 * Tests only. Turn the retry on or off whatever the platform, and shorten its
 * waits or replace them with a promise the test releases; `undefined` restores
 * the defaults. Reset by the store's `resetForTesting`, so a shortened schedule
 * cannot leak into the next test.
 */
export function setWriteRetryForTesting(
  options:
    | { enabled: boolean; delaysMs?: readonly number[]; sleep?: (ms: number) => Promise<void> }
    | undefined,
): void {
  enabled = options?.enabled ?? process.platform === "win32";
  delaysMs = options?.delaysMs ?? DEFAULT_DELAYS_MS;
  sleep = options?.sleep ?? realSleep;
  restoreWaited = 0;
}
