/**
 * The page-editing plugin's own time (PR 4.5's target: under 8 ms per
 * keystroke at 75 pages, ADR-063 rule 7), as `performance.measure` entries
 * named `WORK`, each with `{ serial, part }` in its detail.
 *
 * Exclusive: `ours` times a plugin entry point (a state apply, the view
 * update, a key handler); `foreign` around a call that leaves the plugin (a
 * dispatch, another plugin's handler, a caller's callback) stops the clock,
 * and any entry point reached from inside it is timed as its own entry. Every
 * entry opened in one synchronous run shares a serial (one keystroke); the
 * serial closes at the next microtask.
 */

export const WORK = "pmd-pe-work";

/** Entries kept before the oldest are cleared (one keystroke makes a handful). */
const KEEP_SERIALS = 2000;

let depth = 0;
let start = 0;
let part = "";
let serial = 0;
let open = false;

function stop(): void {
  performance.measure(WORK, { start, end: performance.now(), detail: { serial, part } });
}

/** The serial of the keystroke being timed now, or null between keystrokes. */
export function currentSerial(): number | null {
  return open ? serial : null;
}

/**
 * `fn`, timed as the plugin's own work under `name` unless already inside some.
 * `at`, a serial from `currentSerial`, files it under that keystroke (work
 * queued by a keystroke and run after its serial closed, as the page pass is).
 */
export function ours<T>(name: string, fn: () => T, at: number | null = null): T {
  if (depth > 0) return fn();
  const was = serial;
  if (at !== null) serial = at;
  else if (!open) {
    open = true;
    serial++;
    if (serial % KEEP_SERIALS === 0) performance.clearMeasures(WORK);
    queueMicrotask(() => {
      open = false;
    });
  }
  part = name;
  start = performance.now();
  depth = 1;
  try {
    return fn();
  } finally {
    depth = 0;
    stop();
    // A serial opened inside (an entry reached through `foreign`) stays
    // counted, or the next keystroke would reuse it.
    if (at !== null) serial = Math.max(serial, was, at);
  }
}

/** `fn`, a call out of the plugin, left out of the plugin's own time. */
export function foreign<T>(fn: () => T): T {
  if (depth === 0) return fn();
  const was = part;
  stop();
  depth = 0;
  try {
    return fn();
  } finally {
    depth = 1;
    part = was;
    start = performance.now();
  }
}
