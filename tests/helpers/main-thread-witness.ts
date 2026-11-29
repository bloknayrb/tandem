import { vi } from "vitest";

/** What `observeMainThread` saw while `fn` ran. */
export interface MainThreadObservation<T> {
  value: T;
  /** Firings of a 10 ms interval before `fn` settled. */
  ticks: number;
  /**
   * The longest stretch, in ms, in which the interval could not fire: between
   * the interval's start, each firing, and `fn` settling.
   */
  maxGapMs: number;
  /** Main-thread `RegExp.prototype.exec` calls on `haystack` or with `pattern`'s source. */
  execs: number;
}

/**
 * Run `fn` and report three witnesses that it did not run the regex on this
 * thread (#1911 — the old witness was a tick RATE, which a loaded machine or
 * Windows' 15.6 ms timer granularity drags down with nothing blocked):
 *
 * - `execs`: calls of `RegExp.prototype.exec` ON THIS THREAD whose haystack is
 *   `haystack` OR whose regex has `pattern` as its source. A worker runs in its
 *   own isolate, so the spy never sees the worker's execs. Replacing `exec`
 *   also takes V8 off its fast path, so `match`, `matchAll`, `replace`,
 *   `search` and `split` reach the spy too. Counting both keys means a
 *   rewritten pattern on the real haystack, and the real pattern on a derived
 *   haystack, are each still seen; give each spec a haystack and a pattern that
 *   nothing else on this thread searches with.
 * - `ticks`: only `>= 1` is asserted, which is about ORDER, not rate: a fully
 *   synchronous main-thread implementation returns an already-settled promise,
 *   resumed in a microtask, so it scores exactly 0 however long it blocked.
 * - `maxGapMs`: a SYNCHRONOUS block that then settles on a later macrotask (an
 *   `Atomics.wait` on the worker, say) lets the overdue interval fire once, so
 *   `ticks >= 1` holds; the gap it leaves does not. Assert it against a bound
 *   far above any scheduler stall (the callers use 1000 ms), so load cannot trip
 *   it but a multi-second block still does.
 *
 * Blind spots, named: an implementation that captured `exec` before the spy
 * was installed and calls it via `.call`; and a contrived one that blocks this
 * thread with NON-regex work for less than the gap bound at a time.
 * Neither is the #1795 bug class.
 */
export async function observeMainThread<T>(
  haystack: string,
  pattern: string,
  fn: () => Promise<T>,
): Promise<MainThreadObservation<T>> {
  const spy = vi.spyOn(RegExp.prototype, "exec");
  let ticks = 0;
  let maxGapMs = 0;
  let last = performance.now();
  const mark = () => {
    const now = performance.now();
    maxGapMs = Math.max(maxGapMs, now - last);
    last = now;
  };
  const interval = setInterval(() => {
    ticks++;
    mark();
  }, 10);
  try {
    const value = await fn();
    mark();
    const execs = spy.mock.calls.filter(
      ([input], i) =>
        input === haystack || (spy.mock.contexts[i] as RegExp | undefined)?.source === pattern,
    ).length;
    return { value, ticks, maxGapMs, execs };
  } finally {
    clearInterval(interval);
    spy.mockRestore();
  }
}
