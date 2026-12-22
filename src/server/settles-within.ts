/**
 * Wait for `work`, but no longer than `ms`: `true` when it settled in time,
 * `false` when the wait was given up. The work itself is not cancelled, and a
 * rejection inside the time reaches the caller. Used by `shutdown()`, where a
 * hung step must not hold the process past the desktop shell's hard kill.
 */
export async function settlesWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), Math.max(0, ms));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
