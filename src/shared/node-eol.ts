/**
 * Node.js release lines and their end-of-life dates (ADR-059).
 *
 * `node-eol.json` is a hand copy of the `start`, `lts` and `end` fields of
 * nodejs/Release's `schedule.json`, one entry per line from 20 on. The advisory
 * `node-sidecar-pin` CI job compares it with the live file and goes red when
 * Node moves a date or starts a line this table lacks
 * (`scripts/ci/node-sidecar-pin.mjs`, `checkEolTable`).
 *
 * A line is past end of life from the first moment of its `end` date (UTC):
 * Node names the day support stops, not the last day of support.
 *
 * Read by `tandem doctor`'s `node-security` check (warn on an EOL Node), by
 * setup's system-Node walk (skip an EOL Node when choosing the bridge's Node),
 * and by the pin check (the bundled Node on an EOL line turns `check` red, as
 * a backstop to the yearly rotation issue). Everything here takes `now`, so no
 * test depends on the wall clock.
 */

import NODE_RELEASE_LINES from "./node-eol.json";

interface NodeReleaseLine {
  start: string;
  lts?: string;
  end: string;
}

const LINES: Readonly<Record<string, NodeReleaseLine>> = NODE_RELEASE_LINES;

/**
 * A release candidate, alpha, nightly or other prerelease build: anything after
 * `X.Y.Z-`, with or without the leading `v`. Doctor warns on one and setup's
 * walk never records one, through this one test.
 */
export function isPrereleaseNodeVersion(version: string): boolean {
  return /^v?\d+\.\d+\.\d+-/.test(version.trim());
}

const dayStart = (date: string): number => Date.parse(`${date}T00:00:00Z`);

/** The line's end-of-life date (`YYYY-MM-DD`), or undefined for a line the table lacks. */
export function nodeLineEndOfLife(major: number): string | undefined {
  const key = String(major);
  return Object.hasOwn(LINES, key) ? LINES[key]?.end : undefined;
}

/** Has `major` reached end of life at `now`? A line the table lacks is not known to have. */
export function isNodeLinePastEol(major: number, now: Date = new Date()): boolean {
  const end = nodeLineEndOfLife(major);
  return end !== undefined && now.getTime() >= dayStart(end);
}

/**
 * The line to tell someone on an EOL or prerelease Node to move to: the lowest
 * line above `major` that is LTS at `now` and not past end of life, or, when no
 * higher line is LTS yet (25.x between its end and 26's LTS date), the newest
 * supported LTS line below it. Undefined when the table names none (it is out
 * of date; CI says so).
 */
export function nextSupportedLtsLine(major: number, now: Date = new Date()): number | undefined {
  const t = now.getTime();
  const supported = Object.entries(LINES)
    .filter(
      ([, line]) => line.lts !== undefined && dayStart(line.lts) <= t && t < dayStart(line.end),
    )
    .map(([key]) => Number(key));
  const above = supported.filter((m) => m > major);
  return above.length > 0
    ? Math.min(...above)
    : supported.length > 0
      ? Math.max(...supported)
      : undefined;
}
