#!/usr/bin/env node

/**
 * Is the bundled Node runtime (scripts/node-sidecar-version.mjs) still current
 * on its release line?
 *
 * #1747: the pin sat at 22.17.0 (2025-06-24) for fourteen months while five
 * security releases shipped past it. Nothing noticed, because CI runs
 * `node-version: 22` — the latest — so the tests never exercised the runtime
 * that actually ships to desktop users.
 *
 * **Three outcomes, not two.** A gate that can only pass or fail gets muted by
 * its first flake (#1229), and this one reaches the network. So:
 *
 *   0  the pin is at or above the newest security release on its line
 *   1  the pin is behind — the failure this exists to detect
 *   3  could not evaluate: the fetch failed, the payload was not the release
 *      index, the line has no entries, or the line has gone quiet long enough
 *      that "no newer security release" stops meaning "up to date"
 *
 * That last case is the one worth spelling out. Node 22 leaves maintenance in
 * April 2027. After that no new 22.x security releases appear, so a pure
 * "is anything newer?" check would return 0 forever against an unsupported
 * runtime — indistinguishable from being current, which is the quietest form of
 * the #1229 failure. `LINE_STALE_MONTHS` converts that silence into a verdict of
 * "ask a human" rather than a verdict of "fine".
 *
 * **It also checks `tandem doctor`'s security floors (#2305).**
 * `src/cli/node-security-floors.json` holds, per release line, the newest Node
 * security release doctor knows about; `tandem doctor` warns an npm-install
 * user below it. Nothing used to notice when Node shipped the next security
 * release, so doctor kept passing a runtime that lacked it. `checkSecurityFloors`
 * reports, per line, a floor behind that line's newest `security: true` release,
 * a floor that is not itself one (a typo, or a version not yet released, which
 * would make doctor warn every user), and a security release on a line newer
 * than every floor. A floor line with no index entries cannot be evaluated.
 *
 * The two verdicts combine worst-first: BEHIND (1) over CANNOT_EVALUATE (3) over
 * OK (0), so neither half's 3 can mask the other half's 1.
 *
 * The job that runs this is ADVISORY (it is not in the required set): it reaches
 * the network, and a nodejs.org outage must not block merges. Its shape is
 * pinned from inside `check` by tests/scripts/node-sidecar-pin-wiring.test.ts,
 * per ADR-051. **Note:** that wiring test also runs this script as a real process
 * against live nodejs.org, with `--pin-only`, and accepts only 0 or 3, so a stale
 * PIN turns the required `check` job red too, from the day Node publishes the
 * security release, on every PR, until the pin is bumped. The floors stay
 * advisory: `--pin-only` skips them, so a stale floor shows only in this job
 * (Bryan's decision on #2728, 2026-12-13).
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_NODE_VERSION } from "../node-sidecar-version.mjs";

export const NODE_INDEX_URL = "https://nodejs.org/dist/index.json";

export const EXIT_OK = 0;
export const EXIT_BEHIND = 1;
export const EXIT_CANNOT_EVALUATE = 3;

/**
 * How long the pinned major line may go without ANY release before this reports
 * "cannot evaluate" instead of "current". Node's LTS lines ship roughly monthly
 * while supported, so nine months of silence means the line is over, not calm.
 */
export const LINE_STALE_MONTHS = 9;

/** Numeric semver compare. Never string compare: "22.9.0" > "22.23.2" lexically. */
export function compareVersions(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

const stripV = (v) => (typeof v === "string" && v.startsWith("v") ? v.slice(1) : v);

/**
 * Pure verdict, given a pinned version and a parsed release index. Separated
 * from the fetch so the wiring test can drive every branch — but note the fetch
 * itself is injected rather than hidden in main(), so the CANNOT_EVALUATE path
 * is testable too rather than resting on someone having once broken the URL by
 * hand.
 */
export function evaluatePin({ pinned, index, now = new Date() }) {
  if (!Array.isArray(index)) {
    return {
      code: EXIT_CANNOT_EVALUATE,
      message: "Release index is not an array — cannot evaluate.",
    };
  }
  const major = pinned.split(".")[0];
  const line = index.filter(
    (entry) =>
      entry &&
      typeof entry.version === "string" &&
      stripV(entry.version).split(".")[0] === major &&
      /^\d+\.\d+\.\d+$/.test(stripV(entry.version)),
  );
  if (line.length === 0) {
    return {
      code: EXIT_CANNOT_EVALUATE,
      message: `Release index carries no v${major}.x entries — cannot evaluate.`,
    };
  }

  const newest = line
    .map((e) => stripV(e.version))
    .sort(compareVersions)
    .at(-1);

  const newestDate = line
    .map((e) => Date.parse(e.date ?? ""))
    .filter((t) => Number.isFinite(t))
    .sort((a, b) => a - b)
    .at(-1);
  if (newestDate !== undefined) {
    const monthsQuiet = (now.getTime() - newestDate) / (1000 * 60 * 60 * 24 * 30.44);
    if (monthsQuiet > LINE_STALE_MONTHS) {
      return {
        code: EXIT_CANNOT_EVALUATE,
        message:
          `The v${major}.x line has had no release in ${monthsQuiet.toFixed(1)} months ` +
          `(newest ${newest}). Past end-of-life, "nothing newer" stops meaning "up to date": ` +
          "decide whether to move the sidecar to a supported line.",
      };
    }
  }

  const behind = line
    .filter((e) => e.security === true)
    .map((e) => stripV(e.version))
    .filter((v) => compareVersions(pinned, v) < 0)
    .sort(compareVersions);

  if (behind.length > 0) {
    return {
      code: EXIT_BEHIND,
      message:
        `Bundled Node is pinned at ${pinned}, behind ${behind.length} security ` +
        `release(s) on the ${major}.x line: ${behind.join(", ")}. ` +
        `Newest ${major}.x is ${newest}. Update DEFAULT_NODE_VERSION and the ` +
        "hashes in scripts/node-sidecar-version.mjs.",
    };
  }

  return {
    code: EXIT_OK,
    message: `Bundled Node ${pinned} is current on the ${major}.x line (newest ${newest}).`,
  };
}

/** `tandem doctor`'s floors file, the one `src/cli/doctor.ts` imports. Resolved from this script, not cwd. */
export const SECURITY_FLOORS_PATH = fileURLToPath(
  new URL("../../src/cli/node-security-floors.json", import.meta.url),
);

/** The floors doctor bundles, read from the same file it imports. */
export function loadSecurityFloors(file = SECURITY_FLOORS_PATH) {
  return JSON.parse(readFileSync(file, "utf-8"));
}

const majorOf = (v) => Number(v.split(".")[0]);

/** Worst of several exit codes: BEHIND over CANNOT_EVALUATE over OK. */
export function worstCode(codes) {
  if (codes.includes(EXIT_BEHIND)) return EXIT_BEHIND;
  if (codes.includes(EXIT_CANNOT_EVALUATE)) return EXIT_CANNOT_EVALUATE;
  return EXIT_OK;
}

/**
 * Pure check of doctor's security floors against a parsed release index. Returns
 * one finding per problem (`code` BEHIND or CANNOT_EVALUATE) plus the combined
 * code; an empty `findings` with `code` OK means every floor is current.
 */
export function checkSecurityFloors({ floors, index }) {
  if (!Array.isArray(index)) {
    const finding = {
      code: EXIT_CANNOT_EVALUATE,
      message: "Release index is not an array — cannot evaluate the security floors.",
    };
    return { code: finding.code, findings: [finding] };
  }
  const releases = index
    .filter((e) => e && typeof e.version === "string" && /^\d+\.\d+\.\d+$/.test(stripV(e.version)))
    .map((e) => ({ version: stripV(e.version), security: e.security === true }));
  const fix =
    "Update src/cli/node-security-floors.json (and tests/cli/doctor.test.ts) so tandem doctor " +
    "warns against the newest security release on each line.";

  if (!Array.isArray(floors) || floors.length === 0) {
    // Checked before `maxFloorMajor`: Math.max() of nothing is -Infinity, which
    // would report every Node line ever shipped as uncovered instead of naming
    // the real fault. An empty list means doctor checks nothing, so it fails.
    const finding = {
      code: EXIT_BEHIND,
      message: `tandem doctor's security floors list is empty or not an array, so doctor checks no Node line. ${fix}`,
    };
    return { code: finding.code, findings: [finding] };
  }
  const malformed = floors.findIndex(
    (f) => !f || typeof f.version !== "string" || !/^\d+\.\d+\.\d+$/.test(f.version),
  );
  if (malformed !== -1) {
    // `majorOf` would throw on a missing version; name the entry instead.
    const finding = {
      code: EXIT_BEHIND,
      message: `tandem doctor's security floors entry ${malformed} has no "version" of the form X.Y.Z. ${fix}`,
    };
    return { code: finding.code, findings: [finding] };
  }

  const findings = [];
  for (const { version: floor } of floors) {
    const major = majorOf(floor);
    const line = releases.filter((r) => majorOf(r.version) === major);
    if (line.length === 0) {
      findings.push({
        code: EXIT_CANNOT_EVALUATE,
        message: `Release index carries no v${major}.x entries — cannot evaluate doctor's ${major}.x security floor (${floor}).`,
      });
      continue;
    }
    const securityVersions = line
      .filter((r) => r.security)
      .map((r) => r.version)
      .sort(compareVersions);
    const newest = securityVersions.at(-1);
    if (newest !== undefined && compareVersions(floor, newest) < 0) {
      findings.push({
        code: EXIT_BEHIND,
        message: `tandem doctor's ${major}.x security floor is ${floor}, behind the newest ${major}.x security release, ${newest}. ${fix}`,
      });
    } else if (!securityVersions.includes(floor)) {
      // A floor ahead of every security release, or one that is not a security
      // release at all, makes doctor warn users who are in fact patched.
      findings.push({
        code: EXIT_BEHIND,
        message: `tandem doctor's ${major}.x security floor ${floor} is not a ${major}.x security release on nodejs.org (newest: ${newest ?? "none"}). ${fix}`,
      });
    }
  }

  const maxFloorMajor = Math.max(...floors.map((f) => majorOf(f.version)));
  const uncovered = new Map();
  for (const r of releases) {
    const major = majorOf(r.version);
    if (!r.security || major <= maxFloorMajor) continue;
    const seen = uncovered.get(major);
    if (seen === undefined || compareVersions(seen, r.version) < 0) uncovered.set(major, r.version);
  }
  for (const [major, version] of [...uncovered].sort((a, b) => a[0] - b[0])) {
    findings.push({
      code: EXIT_BEHIND,
      message: `Node's ${major}.x line has a security release (${version}) newer than every tandem doctor security floor, so doctor passes an unpatched ${major}.x. ${fix}`,
    });
  }

  return { code: worstCode(findings.map((f) => f.code)), findings };
}

async function fetchIndex(url = NODE_INDEX_URL) {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`HTTP ${resp.status} from ${url}`);
  return await resp.json();
}

/**
 * @param {{ pinned?: string, floors?: Array<{ version: string }>, load?: () => Promise<any>, loadFloors?: () => any, pinOnly?: boolean }} [options]
 * `pinOnly` checks the pin alone and never reads the floors (the live run inside `check`).
 */
export async function main({
  pinned = DEFAULT_NODE_VERSION,
  floors,
  load = fetchIndex,
  loadFloors = loadSecurityFloors,
  pinOnly = false,
} = {}) {
  if (!pinOnly && floors === undefined) {
    // Read here, not as a default parameter: a missing or unparseable file must
    // end as a named ::error:: verdict, not an unhandled rejection.
    try {
      floors = loadFloors();
    } catch (err) {
      console.error(
        `::error::node-sidecar-pin: could not read tandem doctor's security floors (${SECURITY_FLOORS_PATH}): ${err.message}`,
      );
      return EXIT_BEHIND;
    }
  }
  let index;
  try {
    index = await load();
  } catch (err) {
    // Cannot evaluate is deliberately NOT a pass. A network failure that
    // reported success would make this gate mute itself the first time
    // nodejs.org hiccuped.
    console.error(`::warning::node-sidecar-pin: could not read the release index: ${err.message}`);
    return EXIT_CANNOT_EVALUATE;
  }

  const report = (code, message) => {
    if (code === EXIT_BEHIND) console.error(`::error::${message}`);
    else if (code === EXIT_CANNOT_EVALUATE) console.error(`::warning::${message}`);
    else console.log(message);
  };

  const pin = evaluatePin({ pinned, index });
  report(pin.code, pin.message);
  if (pinOnly) return pin.code;

  const security = checkSecurityFloors({ floors, index });
  for (const finding of security.findings) report(finding.code, finding.message);
  if (security.findings.length === 0) {
    report(
      EXIT_OK,
      `tandem doctor's security floors (${floors.map((f) => f.version).join(", ")}) are current.`,
    );
  }

  return worstCode([pin.code, security.code]);
}

// Only run when invoked as a script, so the wiring test can import the exports.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // `process.exitCode` rather than `process.exit(code)`: exiting abruptly from
  // inside the fetch's promise chain trips a libuv assertion on Windows
  // (`!(handle->flags & UV_HANDLE_CLOSING)`) and the shell then sees 127 --
  // a false red that looks nothing like this gate's own verdicts.
  main({ pinOnly: process.argv.includes("--pin-only") }).then((code) => {
    process.exitCode = code;
  });
}
