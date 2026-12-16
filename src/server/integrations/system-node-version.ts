/**
 * Which Node version setup's system-Node walk may record in Claude Code's
 * bridge entry: the floor, the prerelease screen and the end-of-life screen
 * (ADR-059). Split out of `node-binary.ts`, which re-exports every name here.
 */

import { isNodeLinePastEol, isPrereleaseNodeVersion } from "../../shared/node-eol.js";

/**
 * The oldest Node the bridge entry may name: `package.json`'s `engines.node`.
 * `tests/server/integrations/system-node.test.ts` pins it to that field and to
 * doctor's `MIN_NODE_VERSION`, so the three cannot drift apart.
 */
export const SYSTEM_NODE_MIN_VERSION = "22.12.0";

/** Parse `v22.12.0` (with any suffix) into a comparable triplet, or null. */
export function parseNodeVersionTriplet(out: string): [number, number, number] | null {
  const m = /^v(\d+)\.(\d+)\.(\d+)/.exec(out.trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** Is `out` (a `node --version` stdout) at least {@link SYSTEM_NODE_MIN_VERSION}? */
const SYSTEM_NODE_FLOOR = parseNodeVersionTriplet(`v${SYSTEM_NODE_MIN_VERSION}`) as [
  number,
  number,
  number,
];

export function meetsSystemNodeFloor(out: string): boolean {
  const have = parseNodeVersionTriplet(out);
  const floor = SYSTEM_NODE_FLOOR;
  if (have === null) return false;
  for (let i = 0; i < 3; i++) {
    if (have[i] !== floor[i]) return have[i] > floor[i];
  }
  return true;
}

/**
 * May the walk record this PATH Node in the bridge entry (ADR-059)? It must
 * meet {@link SYSTEM_NODE_MIN_VERSION}, be a released build (not an alpha, RC
 * or nightly) and be on a line that has not reached end of life at `now`. A
 * refused candidate does not stop the walk: the next durable PATH Node is
 * probed, within {@link SYSTEM_NODE_MAX_PROBES}, and with none the bridge falls
 * back to the running Node (`durableRunningNode`, which keeps the floor alone
 * so an npm install whose only Node is end-of-life still gets a bridge; doctor
 * warns about that Node instead). A wrong clock only moves the choice between
 * candidates that all passed the same screens, never to a less trusted one.
 */
export function isRecordableSystemNode(out: string, now: Date = new Date()): boolean {
  const have = parseNodeVersionTriplet(out);
  return (
    have !== null &&
    meetsSystemNodeFloor(out) &&
    !isPrereleaseNodeVersion(out) &&
    !isNodeLinePastEol(have[0], now)
  );
}
