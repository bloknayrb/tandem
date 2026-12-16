/**
 * `tandem doctor`'s Node version parsing and its `node-security` verdict
 * (#2305, ADR-059), split out of `doctor.ts`, which re-exports the public
 * names. Pure: `now` is a parameter, so no verdict depends on the clock of the
 * machine running the tests.
 */

import {
  isNodeLinePastEol,
  isPrereleaseNodeVersion,
  nextSupportedLtsLine,
  nodeLineEndOfLife,
} from "../shared/node-eol.js";
import NODE_SECURITY_FLOOR_DATA from "./node-security-floors.json";

export interface ParsedNodeVersion {
  major: number;
  minor: number;
  patch: number;
}

/**
 * Prefix-anchored only (no trailing `$`): a nightly/RC `process.version`
 * looks like `v25.0.0-nightly20250101abcdef` or `v23.0.0-rc.1`, and the
 * numeric triplet at the front is all a floor comparison needs — the suffix
 * is noise, not a parse failure. Minor/patch are optional and default to 0,
 * so a bare `v22` still resolves (not a real `process.version` shape, but
 * defensive: the predecessor's major-only `Number.parseInt` accepted it, and
 * this must not narrow what parses without saying so).
 */
export function parseNodeVersion(version: string): ParsedNodeVersion | null {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(version);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: match[2] === undefined ? 0 : Number(match[2]),
    patch: match[3] === undefined ? 0 : Number(match[3]),
  };
}

/** `a < b` on major, then minor, then patch. Nothing in it is Node-specific. */
export function isOlderTriplet(a: ParsedNodeVersion, b: ParsedNodeVersion): boolean {
  if (a.major !== b.major) return a.major < b.major;
  if (a.minor !== b.minor) return a.minor < b.minor;
  return a.patch < b.patch;
}

/**
 * The newest known security floor per release line, for the npm global install
 * (the desktop app ships its own Node); separate from the build floor
 * `MIN_NODE_VERSION` (doctor.ts). Imported from `node-security-floors.json` so tsup
 * inlines it, and so `scripts/ci/node-sidecar-pin.mjs` reads the same file and
 * goes red in its advisory job (not `check`) when a floor trails nodejs.org's
 * newest security release on its line (#2305). Each floor names its own release:
 * one release need not fix every line. Ascending, one per major (wiring-pinned):
 * {@link evaluateNodeSecurity} takes the first floor whose major is >= the
 * running one, so a line the end-of-life table does not list (21, or pre-20)
 * gets the next one up; a listed line past end of life is warned about first.
 */
export const NODE_SECURITY_FLOORS: ReadonlyArray<{ version: string; release: string }> =
  NODE_SECURITY_FLOOR_DATA;

const SECURITY_FLOORS = NODE_SECURITY_FLOORS.map((floor) => ({
  ...floor,
  parsed: parseNodeVersion(floor.version) as ParsedNodeVersion,
}));

/**
 * Warn, never fail: the install runs. An unreadable version is `node-version`'s to fail.
 *
 * Checked in order (ADR-059): a prerelease Node, then a Node on a line past end
 * of life (`src/shared/node-eol.json`), then the newest known security release
 * on its line (`node-security-floors.json`). `now` is injectable so the EOL
 * verdict never depends on the clock of the machine running the tests.
 */
export function evaluateNodeSecurity(
  version: string,
  now: Date = new Date(),
  bundled = false,
): {
  status: "pass" | "warn";
  message: string;
  fix?: string;
} {
  const parsed = parseNodeVersion(version);
  if (!parsed) {
    return { status: "pass", message: `Node.js ${version} — version unreadable; see node-version` };
  }
  if (isPrereleaseNodeVersion(version)) {
    return {
      status: "warn",
      message: `Node.js ${version} is a prerelease build, which Node.js does not support for everyday use`,
      fix: "Install a released Node.js LTS version from https://nodejs.org",
    };
  }
  if (isNodeLinePastEol(parsed.major, now)) {
    const next = nextSupportedLtsLine(parsed.major, now);
    // The desktop app runs its own bundled Node: a Node download changes
    // nothing there, a Tandem update does (the yearly rotation moves it).
    if (bundled) {
      return {
        status: "warn",
        message: `Node.js ${version} (bundled with Tandem) — the ${parsed.major}.x line reached end of life on ${nodeLineEndOfLife(parsed.major)} and gets no more security fixes`,
        fix: "Update Tandem to the latest version",
      };
    }
    return {
      status: "warn",
      message: `Node.js ${version} — the ${parsed.major}.x line reached end of life on ${nodeLineEndOfLife(parsed.major)} and gets no more security fixes`,
      fix:
        next === undefined
          ? "Upgrade to a supported Node.js LTS line from https://nodejs.org"
          : `Upgrade to Node.js ${next} or later from https://nodejs.org`,
    };
  }
  // The first known line at or above this one: the same line, or the next line up.
  const floor = SECURITY_FLOORS.find((f) => f.parsed.major >= parsed.major);
  if (!floor) {
    return {
      status: "pass",
      message: `Node.js ${version} is on a newer line than any Node.js security release doctor knows`,
    };
  }
  const fixedOn = `the ${floor.release} (fixed on the ${floor.parsed.major}.x line in ${floor.version})`;
  const fix = `Upgrade to Node.js ${floor.version} or later from https://nodejs.org`;
  if (floor.parsed.major !== parsed.major) {
    const message = `Node.js ${version} — this release line has no fix doctor knows of; newest known is ${fixedOn}`;
    return { status: "warn", message, fix };
  }
  if (isOlderTriplet(parsed, floor.parsed)) {
    return { status: "warn", message: `Node.js ${version} — unpatched against ${fixedOn}`, fix };
  }
  return { status: "pass", message: `Node.js ${version} includes ${fixedOn}` };
}
