/**
 * Where a slow live layout spent its time, printed to stderr so a CI log can
 * say which step crossed page editing's one-second limit (rule 7,
 * `MAX_LAYOUT_MS` in the client's mode.ts). The Intel Mac runner's first
 * layout of a file takes just over a second, and until a run names the step
 * no warm-up can be aimed at it.
 *
 * Only times and counts are printed, never text from the document.
 */

/**
 * A layout at or above this is logged: the client's limit, so every refusal
 * for time is explained (`pmd-slow-layout.test.ts` reads mode.ts to hold the
 * two equal). At most one line a second, as each layout logged took that long.
 */
export const SLOW_LOG_MS = 1000;

/**
 * The steps, in the order the worker passes them: the live text merged, its
 * key found and old runs let go, the text prepared, the engine's layout, the
 * container parsed again for the body's paths, the record read, its hits and
 * page ranges, and the runs the client asked for. A step that did not run is
 * left out, and whatever no mark closed is printed last as `rest`, so the
 * steps always add up to the total.
 */
export type LayoutStep =
  | "merge"
  | "key"
  | "prepare"
  | "engine"
  | "parse"
  | "record"
  | "hits"
  | "runs";

/** A layout of the live text (page editing's) or of the file on disk. */
export type LayoutSource = "live" | "disk";

export class StepClock {
  private readonly steps: [LayoutStep, number][] = [];
  private last: number;

  constructor(
    private readonly startedAt: number,
    private readonly source: LayoutSource,
    private readonly now: () => number = () => performance.now(),
  ) {
    this.last = startedAt;
  }

  /** Close the step that ran since the last mark (or since the start). */
  mark(step: LayoutStep): void {
    const at = this.now();
    this.steps.push([step, at - this.last]);
    this.last = at;
  }

  /** The stderr line for a layout of `totalMs`, or null when it was fast enough. */
  line(totalMs: number, nth: number): string | null {
    if (totalMs < SLOW_LOG_MS) return null;
    const marked = this.steps.reduce((sum, [, ms]) => sum + ms, 0);
    const rest = Math.max(0, Math.round(totalMs - marked));
    const parts = [...this.steps.map(([s, ms]) => `${s} ${Math.round(ms)}`), `rest ${rest}`];
    return `[pmd-pages] slow ${this.source} layout ${totalMs} ms (layout ${nth} of this worker): ${parts.join(", ")}`;
  }

  /** Print `line` to stderr (stdout is the MCP wire in stdio mode) when there is one. */
  logIfSlow(totalMs: number, nth: number, log: (line: string) => void = console.error): void {
    const text = this.line(totalMs, nth);
    if (text) log(text);
  }

  /** The time since the start, as `layoutMs` reports it. */
  total(): number {
    return Math.round(this.now() - this.startedAt);
  }
}
