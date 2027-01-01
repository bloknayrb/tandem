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
 * left out, and whatever no mark closed is printed last as `rest`. Each is
 * the difference of whole-ms marks, so the steps add up to the total.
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
  /** Each step with its end, in whole ms from the start: printed as differences, so they add up. */
  private readonly steps: [LayoutStep, number][] = [];

  constructor(
    private readonly startedAt: number,
    private readonly source: LayoutSource,
    private readonly now: () => number = () => performance.now(),
  ) {}

  /** Close the step that ran since the last mark (or since the start). */
  mark(step: LayoutStep): void {
    this.steps.push([step, this.total()]);
  }

  /**
   * The stderr line for a layout of `totalMs`, or null when it was fast
   * enough. `engines` is how many engine instances this worker had built by
   * then (a layout's own included), so 1 is a cold first one.
   */
  line(totalMs: number, engines: number, failed = false): string | null {
    if (totalMs < SLOW_LOG_MS) return null;
    let at = 0;
    const parts = this.steps.map(([s, end]) => {
      const ms = end - at;
      at = end;
      return `${s} ${ms}`;
    });
    parts.push(`rest ${Math.max(0, totalMs - at)}`);
    const what = `slow ${this.source} layout ${totalMs} ms${failed ? ", failed" : ""}`;
    return `[pmd-pages] ${what} (${engines} engines built by this worker): ${parts.join(", ")}`;
  }

  /** Print `line` to stderr (stdout is the MCP wire in stdio mode) when there is one. */
  logIfSlow(
    totalMs: number,
    engines: number,
    failed = false,
    log: (line: string) => void = console.error,
  ): void {
    const text = this.line(totalMs, engines, failed);
    if (text) log(text);
  }

  /** The time since the start, as `layoutMs` reports it. */
  total(): number {
    return Math.round(this.now() - this.startedAt);
  }
}
