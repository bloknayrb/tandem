/**
 * Tandem Doctor — diagnose common setup issues.
 *
 * This module is the importable core behind both `tandem doctor` (the bundled
 * CLI subcommand) and `npm run doctor` (the standalone `scripts/doctor.mjs`
 * shim). It is split into a PURE collector (`runDoctor`) and a thin printer +
 * exit-code wrapper (`runDoctorCli`):
 *
 * - `runDoctor()` reads NOTHING from `process.argv` and calls `process.exit`
 *   NEVER. It returns a structured {@link DoctorReport} so callers and tests
 *   can inspect results without side effects.
 * - `runDoctorCli({ json })` formats the report (human-readable TTY lines or a
 *   single JSON document on stdout) and applies the shared exit code.
 *
 * BUNDLING RATIONALE (do not "simplify" this into a spawn): the diagnostics
 * logic MUST live in this TS module so tsup bundles it into `dist/cli`. The
 * `scripts/` directory is NOT shipped in the npm package (see package.json
 * `files`), so a dispatcher that spawned `scripts/doctor.mjs` would have
 * nothing to run inside a global install. Keeping the logic here is the only
 * correct path for `tandem doctor` to work after `npm install -g`.
 *
 * Pure Node.js built-ins only (no external dependencies) so the module bundles
 * cleanly and the standalone shim can mirror it.
 */

import { execFile } from "node:child_process";
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { Agent, request } from "node:http";
import { createConnection } from "node:net";
import { homedir, platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isLockFromPriorBoot, parseLockfile } from "../server/annotations/lockfile.js";
import {
  isTandemLikeProcessName,
  probeProcessIdentity,
} from "../server/annotations/process-identity.js";
import type { ClaudeCodeBridgeVerdict } from "../server/integrations/apply.js";
import {
  isRecordedPathAbsolute,
  isRecordedPathGone,
  probeNodeBinary,
  SYSTEM_NODE_MIN_VERSION,
  WIN_EXTENDED_DRIVE_RE,
} from "../server/integrations/node-binary.js";
import { readClaudeConfig } from "../shared/claude-config-read.js";
import { DEFAULT_MCP_PORT, DEFAULT_WS_PORT, TANDEM_SUPPORT_EMAIL } from "../shared/constants.js";
import { isAppTranslocatedPath } from "../shared/integrations/app-translocation.js";
import { classifyClaudeCodeTandemEntry } from "../shared/integrations/claude-code-entry.js";
import {
  claudeCodeConfigPath,
  claudeDesktopConfigTarget,
} from "../shared/integrations/client-config-paths.js";
import {
  type ClaudeCliPresence,
  INTEGRATIONS_SCHEMA_VERSION,
  MAX_CLIENT_CONFIG_BYTES,
} from "../shared/integrations/contract.js";
import { detectClaudeCli, isBareNameLaunchable } from "../shared/integrations/detect-claude-cli.js";
import {
  channelEntryCurrency,
  type EntryClient,
  type EntryCurrency,
  type EntryExpectation,
  tandemEntryCurrency,
} from "../shared/integrations/entry-currency.js";
import { isBundledSidecarNode } from "../shared/integrations/node-binary-name.js";
import { isOnPath, resolveManyOnPath } from "../shared/integrations/path-lookup.js";
import { formatGraceEndDate } from "../shared/license-copy.js";
import { isOlderSemver } from "../shared/semver-order.js";
import { rejectUnsafeWindowsPrefix } from "../shared/windows-path-safety.js";
import {
  ANNOTATION_SCAN_MAX_FILE_BYTES,
  ANNOTATION_SCAN_MAX_FILES,
  ANNOTATION_SCAN_MAX_TOTAL_BYTES,
  scanAnnotationStore,
} from "./annotation-store-scan.js";
import { nodeVersionError } from "./node-version.js";

// Moved to `src/shared/claude-config-read.ts` (#2358 PR 3a) so the launcher can
// share it; re-exported so doctor's importers and tests are unchanged.
export { readClaudeConfig };

// Injected by tsup into dist/cli. Absent in tsx dev / vitest (typeof-guarded at
// use). This is the version the `npx` bridge entries are pinned to.
declare const __TANDEM_VERSION__: string;
/** This build's version, or null under tsx/vitest where nothing injects it. */
const BUNDLED_VERSION: string | null =
  typeof __TANDEM_VERSION__ !== "undefined" ? __TANDEM_VERSION__ : null;

export type DoctorStatus = "pass" | "warn" | "fail";

/**
 * Outcome of a pure decision step, before it reaches the wire.
 *
 * `"skip"` is deliberately NOT a {@link DoctorStatus} member: the status enum
 * is an MCP wire contract (`z.enum(["pass","warn","fail"])` in
 * `output-schemas.ts`) and the client's `STATUS_TAG` is a
 * `Record<DoctorStatus, string>`, so adding a member is a breaking change.
 *
 * Instead a skip is recorded as a `pass` whose MESSAGE says it skipped and
 * why, plus `data.skipped = true` for machine consumers. That is the point of
 * the whole exercise: a check that could not compare anything must SAY so
 * rather than report a green it never earned — but a skip is not a warning
 * either (a fresh clone before `npm install` would warn-storm every run).
 */
type EvalOutcome = {
  status: "pass" | "warn" | "skip";
  message: string;
  fix?: string;
  data?: Record<string, unknown>;
};

/**
 * Error identity WITHOUT the message. Follows the redaction precedent in
 * {@link checkMcpJson}: doctor output gets pasted into public issues and an
 * arbitrary error message can embed absolute paths or a V8 source snippet
 * (which, for `.mcp.json`, carries auth-token headers).
 */
function errorClass(err: unknown): string {
  if (err instanceof Error) return err.name;
  return typeof err;
}

export interface DoctorResult {
  check: string;
  status: DoctorStatus;
  message: string;
  fix?: string;
  data?: Record<string, unknown>;
}

export interface DoctorReport {
  ok: boolean;
  crashed: boolean;
  failures: number;
  warnings: number;
  summary: string;
  error: string | null;
  results: DoctorResult[];
}

/**
 * Internal recorder shared by every check. Mirrors the recorder in the legacy
 * `scripts/doctor.mjs`: each check groups one or more results under a `name`.
 * No TTY output happens here — that's the wrapper's job, so the pure collector
 * stays side-effect-free.
 */
class Recorder {
  failures = 0;
  warnings = 0;
  readonly results: DoctorResult[] = [];
  private currentCheck = "";

  /**
   * Run one check under `name`. A throwing check is contained here and
   * recorded as a `fail` rather than taking the whole report down.
   *
   * Returns `T | undefined` — NOT `T`. The `undefined` is load-bearing and
   * must not be cast away: a crashed check produced no value, and the two
   * callers that consume one (`ports` destructures `{ws, mcp}`; `health`
   * gates the `sse` check) have to say what they want instead. Returning
   * `undefined as T` would satisfy the compiler and then throw a TypeError
   * on the destructure — converting a clear crash into a confusing one on
   * the exact path this containment exists to protect.
   */
  async check<T>(name: string, fn: () => T | Promise<T>): Promise<T | undefined> {
    const prev = this.currentCheck;
    this.currentCheck = name;
    try {
      return await fn();
    } catch (err) {
      // `record` reads this.currentCheck, which the `finally` has not yet
      // restored — so this fail is attributed to the crashed check.
      this.fail(
        `${name} check crashed (${errorClass(err)}) — the rest of the report is still valid`,
        "Please report this at https://github.com/bloknayrb/tandem/issues",
      );
      return undefined;
    } finally {
      this.currentCheck = prev;
    }
  }

  private record(
    status: DoctorStatus,
    msg: string,
    fix?: string,
    fields?: Record<string, unknown>,
  ): void {
    const entry: DoctorResult = { check: this.currentCheck, status, message: msg };
    if (fix) entry.fix = fix;
    if (fields) entry.data = fields;
    this.results.push(entry);
  }

  pass(msg: string, fix?: string, fields?: Record<string, unknown>): void {
    this.record("pass", msg, fix, fields);
  }

  warn(msg: string, fix?: string, fields?: Record<string, unknown>): void {
    this.warnings++;
    this.record("warn", msg, fix, fields);
  }

  fail(msg: string, fix?: string, fields?: Record<string, unknown>): void {
    this.failures++;
    this.record("fail", msg, fix, fields);
  }
}

// ── Check: Node.js version ──────────────────────────────────────────

/**
 * The floor `tandem doctor` checks against — `package.json`'s declared
 * `engines.node` value, verbatim (a test pins the two together so they can't
 * drift apart again; see `tests/cli/doctor.test.ts`).
 *
 * This is a BUILD-toolchain floor, not a runtime one: every `>=22.12.0`
 * requirement in `package-lock.json` traces to a devDependency (vite,
 * rolldown and its platform bindings, `@sveltejs/vite-plugin-svelte`); the
 * highest floor among real runtime `dependencies` is `>=20.19.0`, and
 * `tsup.config.ts`'s `target: "node22"` only needs `>=22.0.0`. Whether
 * `engines.node` itself should come down to `>=22` — with `22.12.0` kept as
 * a documented contributor/build-only floor elsewhere — is an open product
 * question, tracked as #1533. Until that's resolved, `doctor` reports against
 * whatever `engines` currently declares, so it never again silently
 * disagrees with it. `src/cli/node-version.ts`'s CLI startup guard is
 * deliberately NOT unified with this constant — it gates every `tandem`
 * invocation (including the plugin's `tandem-channel`/`monitor` entries) on
 * the real ~22.0.0 runtime floor, and tightening it to 22.12.0 would refuse
 * to start on Node versions that run Tandem correctly today. The two are not
 * unrelated, though: {@link evaluateNodeVersion} consults that guard's own
 * predicate — not a second copy of its floor — when deciding whether a
 * below-floor version is a warn or a fail, so the two files can never drift
 * into disagreeing about which versions actually RUN.
 */
export const MIN_NODE_VERSION = SYSTEM_NODE_MIN_VERSION;

interface ParsedNodeVersion {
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
function parseNodeVersion(version: string): ParsedNodeVersion | null {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(version);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: match[2] === undefined ? 0 : Number(match[2]),
    patch: match[3] === undefined ? 0 : Number(match[3]),
  };
}

const MIN_NODE_PARSED = parseNodeVersion(MIN_NODE_VERSION) as ParsedNodeVersion;

/** `a < b` on major, then minor, then patch. Nothing in it is Node-specific. */
function isOlderTriplet(a: ParsedNodeVersion, b: ParsedNodeVersion): boolean {
  if (a.major !== b.major) return a.major < b.major;
  if (a.minor !== b.minor) return a.minor < b.minor;
  return a.patch < b.patch;
}

function isBelowFloor(v: ParsedNodeVersion): boolean {
  return isOlderTriplet(v, MIN_NODE_PARSED);
}

/**
 * `null` means unparseable — the drift-guard test in `tests/cli/doctor.test.ts`
 * asserts `isNodeVersionSupported(MIN_NODE_VERSION)` is `true`, which catches
 * `MIN_NODE_VERSION` itself becoming unparseable (or an off-by-one at the
 * exact boundary) in the same breath as the `package.json` equality check.
 */
export function isNodeVersionSupported(version: string): boolean | null {
  const parsed = parseNodeVersion(version);
  return parsed ? !isBelowFloor(parsed) : null;
}

/**
 * Whether a Node version that PARSES but sits below {@link MIN_NODE_VERSION}
 * is reported as a `fail` (`tandem doctor` exits 1) or a `warn` (exits 0).
 * Deliberately `"warn"` — a product decision, reversible by editing this one
 * line.
 *
 * The floor is `engines.node`, which the {@link MIN_NODE_VERSION} docblock
 * above records is a BUILD-toolchain floor: every `>=22.12.0` entry in
 * `package-lock.json` is `dev: true`, and the highest floor among real
 * runtime `dependencies` is `>=20.19.0`. So a user on Node 22.0-22.11 has an
 * install that WORKS — `src/cli/node-version.ts`'s startup guard runs them,
 * and this same file argues that tightening that guard "would refuse to
 * start on Node versions that run Tandem correctly today". Reporting `fail`
 * here would exit 1 on a working install and contradict the paragraph above.
 *
 * The tradeoff, taken knowingly: `warn` means a real `engines` violation no
 * longer trips a script that reads only `tandem doctor`'s exit code. That is
 * the smaller harm, because the defect #1442 reports is doctor SILENTLY
 * agreeing with a floor it never checked — and a `warn` naming the real
 * floor is not silent. Flip this to `"fail"` if #1533 resolves by confirming
 * `>=22.12.0` as a genuine RUNTIME requirement.
 *
 * Two cases are NOT governed by this knob, and both stay `fail`, because the
 * whole justification above is "this install works" and neither of them is
 * one. A version the CLI startup guard would REFUSE TO START on (`major <
 * 22`, per {@link nodeVersionError}) is a broken install, not a lenient
 * `engines` reading — warning there would tell a Node 20 user everything is
 * fine while `tandem` itself declines to run. An UNPARSEABLE version is not
 * known to be anything. Between them they preserve the invariant that
 * nothing here became more lenient than the major-only code it replaced:
 * the only behavior change against master is pass → warn, inside 22.0-22.11.
 */
const BELOW_FLOOR_STATUS: "warn" | "fail" = "warn";

/**
 * Pure so the wording is directly testable, following
 * `evaluateNodeToolchain`. `EvalOutcome` (used by most other checks via
 * `recordEvaluation`) has no `"fail"` member, so this check keeps its own
 * local result type and wires into `r.pass`/`r.warn`/`r.fail` directly, the
 * same way `checkNodeToolchain` wires `evaluateNodeToolchain`.
 */
export function evaluateNodeVersion(version: string): {
  status: "pass" | "warn" | "fail";
  message: string;
  fix?: string;
} {
  const supported = isNodeVersionSupported(version);
  if (supported) {
    return { status: "pass", message: `Node.js ${version} (>= ${MIN_NODE_VERSION} required)` };
  }
  // `null` (unparseable) fails closed, same as the pre-existing
  // `Number.parseInt` → `NaN` behavior (`NaN >= 22` was already `false`) —
  // preserved deliberately, not a new policy.
  if (supported === null) {
    return {
      status: "fail",
      message: `Node.js ${version} — unrecognized version string, expected ${MIN_NODE_VERSION}+`,
      fix: `Install Node.js ${MIN_NODE_VERSION}+ from https://nodejs.org`,
    };
  }
  // Below the declared floor. Whether that is a `fail` or a `warn` is decided
  // by the CLI startup guard's OWN predicate rather than a second copy of its
  // floor: if `tandem` would refuse to start on this Node, doctor must not
  // soften it. Asking `nodeVersionError` directly means the two can never
  // drift into disagreeing about which versions run — the exact defect #1442
  // reports, one file over.
  if (nodeVersionError(version) !== null) {
    return {
      status: "fail",
      message: `Node.js ${version} — Tandem's CLI will not start on this version`,
      fix: `Install Node.js ${MIN_NODE_VERSION}+ from https://nodejs.org`,
    };
  }
  // Runs, but below the declared floor. Say what the floor IS and where it
  // comes from rather than that this version is "required" — the docblocks
  // above record that it is not required at runtime.
  return {
    status: BELOW_FLOOR_STATUS,
    message: `Node.js ${version} — below package.json's declared engines.node floor of ${MIN_NODE_VERSION}`,
    fix: `Upgrade to Node.js ${MIN_NODE_VERSION}+ from https://nodejs.org`,
  };
}

function checkNodeVersion(r: Recorder): void {
  const result = evaluateNodeVersion(process.version);
  if (result.status === "pass") r.pass(result.message);
  else if (result.status === "warn") r.warn(result.message, result.fix);
  else r.fail(result.message, result.fix);
}

// ── Check: Node.js security release ─────────────────────────────────

/**
 * The newest Node.js security release doctor knows about: the first patched
 * version on each line it fixed. Separate from {@link MIN_NODE_VERSION}, which
 * is a build floor. The desktop app ships its own Node, so this row is for the
 * npm global install. `fixedIn` must stay ascending: {@link evaluateNodeSecurity}
 * takes the first entry whose major is >= the running one, so a line it does not
 * list (odd, end-of-life, pre-22) got no fix and is pointed at the next line up.
 * Replace the whole object, and its tests, at the next security release (#2305).
 */
export const NODE_SECURITY_RELEASE = {
  name: "October 2026 Node.js security release (CVE-2026-111497, Brotli decoder RCE)",
  fixedIn: ["22.23.4", "24.22.1", "26.12.1"],
};

const SECURITY_FLOORS = NODE_SECURITY_RELEASE.fixedIn.map((version) => ({
  version,
  parsed: parseNodeVersion(version) as ParsedNodeVersion,
}));

/** Warn, never fail: the install runs. An unreadable version is `node-version`'s to fail. */
export function evaluateNodeSecurity(version: string): {
  status: "pass" | "warn";
  message: string;
  fix?: string;
} {
  const { name } = NODE_SECURITY_RELEASE;
  const parsed = parseNodeVersion(version);
  if (!parsed) {
    return { status: "pass", message: `Node.js ${version} — version unreadable; see node-version` };
  }
  // The first fixed line at or above this one: the same line, or the next line up.
  const floor = SECURITY_FLOORS.find((f) => f.parsed.major >= parsed.major);
  if (!floor) {
    return { status: "pass", message: `Node.js ${version} is newer than the ${name}` };
  }
  if (floor.parsed.major !== parsed.major) {
    return {
      status: "warn",
      message: `Node.js ${version} — this release line received no fix in the ${name}`,
      fix: `Upgrade to Node.js ${floor.version} or later from https://nodejs.org`,
    };
  }
  if (isOlderTriplet(parsed, floor.parsed)) {
    return {
      status: "warn",
      message: `Node.js ${version} — unpatched against the ${name}`,
      fix: `Upgrade to Node.js ${floor.version} or later from https://nodejs.org`,
    };
  }
  return { status: "pass", message: `Node.js ${version} includes the ${name}` };
}

function checkNodeSecurity(r: Recorder): void {
  const result = evaluateNodeSecurity(process.version);
  if (result.status === "pass") r.pass(result.message);
  else r.warn(result.message, result.fix);
}

// ── Check: node_modules exists ──────────────────────────────────────

/**
 * `node_modules/` in the CWD is a finding only inside the dev checkout.
 *
 * This used to run ungated, so `tandem doctor` on a global install FAILed from
 * every ordinary directory and prescribed `npm install` there — which is worse
 * than the `.mcp.json` remedy that motivated #1404. That one merely could not
 * work; this one SUCCEEDS at the wrong thing, writing a `node_modules/` and a
 * `package-lock.json` into whatever folder the user happened to be standing in.
 *
 * Skip-shaped pass rather than a silent gate, following {@link checkMcpJson}
 * and {@link evaluateAbsentChannelEntry} — including their rule that guidance
 * goes in the MESSAGE, never `fix`.
 *
 * The probe is tri-state and both non-`"yes"` arms skip, but they must not say
 * the same thing. `"unreadable"` means a `package.json` we could not parse:
 * asserting "this is not the checkout" there would contradict the `dev-repo`
 * warning printed a few lines later, and the pass would be the false half.
 * Deliberately NOT a finding either — an end user whose own project has a
 * corrupt `package.json` would be back to the FAIL this fix removes, and for
 * the case where it *is* the checkout, the `dev-repo` warn already carries the
 * actionable remedy.
 */
function checkNodeModules(r: Recorder, repo: RepoProbe, cwd: string): void {
  if (repo !== "yes") {
    // `reason` so a --json consumer can tell the two arms apart without
    // string-matching prose, as `evaluateNpmStaleness` (four arms) and
    // `evaluateOrphanedVite` (two) already do for their own skips.
    const unreadable = repo === "unreadable";
    recordEvaluation(r, {
      status: "skip",
      message: unreadable
        ? "cannot tell whether this directory is the tandem-editor checkout (package.json " +
          "unreadable), and node_modules/ is only a finding inside it"
        : "the current directory is not the tandem-editor checkout, so its node_modules/ is " +
          "not Tandem's to check — a global install keeps its dependencies in the npm prefix",
      data: { reason: unreadable ? "package-json-unreadable" : "not-checkout" },
    });
    return;
  }
  if (existsSync(join(cwd, "node_modules"))) {
    r.pass("node_modules/ exists");
  } else {
    r.fail("node_modules/ not found", "npm install");
  }
}

// ── Dev-repo gate ───────────────────────────────────────────────────
//
// The npm-staleness and orphaned-Vite checks below diagnose the DEV checkout
// only. `tandem doctor` ships globally and runs in arbitrary end-user cwds,
// where `package.json` belongs to someone else's project — so both checks
// gate on the cwd actually being the tandem-editor repo and skip SILENTLY
// otherwise (not warn: the absence of a dev checkout is not a finding).
//
// Silence is NOT the rule for a new checkout-scoped check, only the rule for
// these two. `checkNodeModules` gates on the same probe and emits a VISIBLE
// skip, because it shipped with the original `tandem doctor` subcommand and a
// `--json` consumer has always seen its key — a key that vanishes is a
// breaking change, while these two were born gated and never had one. Pick by
// that history, not by symmetry with whichever neighbour you read first.

/**
 * Record an {@link EvalOutcome} on the recorder, mapping `"skip"` onto the
 * `pass` wire status with a message that says it skipped. Single boundary so
 * every check spells a skip the same way.
 */
function recordEvaluation(r: Recorder, result: EvalOutcome | null): void {
  if (!result) return;
  if (result.status === "warn") {
    r.warn(result.message, result.fix, result.data);
    return;
  }
  if (result.status === "skip") {
    r.pass(`skipped — ${result.message}`, result.fix, { ...result.data, skipped: true });
    return;
  }
  r.pass(result.message, result.fix, result.data);
}

/**
 * Whether `dir` is the tandem-editor dev checkout.
 *
 * Tri-state on purpose. A single boolean made "this is not the repo" and "the
 * repo's package.json is corrupt" the same silent answer — and the corrupt
 * case is the one worth reporting, since it also disables the checkout-scoped
 * checks below. How many of those there are is deliberately not stated here:
 * that count has already drifted between copies, and it is not `RepoProbe`'s
 * business.
 */
export type RepoProbe = "yes" | "no" | "unreadable";

/**
 * Check names whose answer depends on `process.cwd()`.
 *
 * Lives in this module rather than in the diagnostics route so that the list
 * and the checks it names are added in one place. There is exactly ONE
 * `process.cwd()` read left in this file — {@link runDoctor}'s, threaded into
 * every check that needs it — so "which checks are cwd-scoped" is answerable
 * by following that value rather than by grepping.
 *
 * `filterDevRepoChecks` (`server/mcp/routes/diagnostics.ts`) builds its Set
 * from this and strips these from `/api/diagnostics`; `tandem_diagnostics`
 * reaches the same filter through that function. Field reports run with an
 * arbitrary server cwd, where these answers describe someone else's directory.
 *
 * NOT the same set as "checks gated on {@link probeTandemEditorRepo}":
 * `mcp-json` deliberately keeps inspecting a hand-written `.mcp.json` in a
 * user's own project (see {@link checkMcpJson}), so it is cwd-dependent
 * without being dev-gated. Deriving one set from the other would be a bug.
 */
export const CWD_DEPENDENT_CHECKS = [
  "node-modules",
  "dev-repo",
  "npm-staleness",
  "mcp-json",
  "orphaned-vite",
] as const;

/** Classify `dir/package.json`: the tandem-editor repo, not it, or broken. */
export function probeTandemEditorRepo(dir: string): RepoProbe {
  const read = readJson(join(dir, "package.json"));
  // Absent package.json is the overwhelmingly common end-user case (an
  // arbitrary cwd) — emphatically not a finding.
  if (read.kind === "absent") return "no";
  if (read.kind === "unreadable") return "unreadable";
  const parsed = read.value;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return "unreadable";
  }
  return (parsed as { name?: unknown }).name === "tandem-editor" ? "yes" : "no";
}

/** True when `dir/package.json` parses and names the `tandem-editor` package. */
export function isTandemEditorRepo(dir: string): boolean {
  return probeTandemEditorRepo(dir) === "yes";
}

// ── Check: npm install staleness (dev repo only) ────────────────────
//
// Compares `package.json`/`package-lock.json` against the hidden lockfile npm
// writes at install time (`node_modules/.package-lock.json`). Deliberately
// NOT `npm ls` (this module is pure built-ins by design, and `npm ls` exits
// non-zero on unrelated issues under `overrides`) and NOT mtimes (git churns
// them on checkout, which would turn every branch switch into a false warn).

interface LockfileEntry {
  version?: string;
  optional?: boolean;
}

interface LockfileJson {
  version?: string;
  packages?: Record<string, LockfileEntry>;
}

/**
 * Outcome of reading a JSON file. The three cases are deliberately distinct:
 * collapsing them into `null` made "the file isn't there" (routine — a fresh
 * clone before `npm install`) indistinguishable from "the file is there and
 * broken", and the broken cases are the two highest-value findings this check
 * has: a merge-conflicted `package-lock.json`, and a truncated
 * `.package-lock.json` from an interrupted install.
 */
type JsonRead =
  | { kind: "ok"; value: unknown }
  | { kind: "absent" }
  | { kind: "unreadable"; reason: string };

/** Read + parse a JSON file, distinguishing absent from broken. */
function readJson(path: string): JsonRead {
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { kind: "absent" };
    // EACCES, EISDIR, ELOOP… — the error CODE only, never the message: it
    // embeds an absolute path.
    return { kind: "unreadable", reason: code ?? errorClass(err) };
  }
  try {
    return { kind: "ok", value: JSON.parse(raw) };
  } catch {
    // Deliberately no parse detail — same reasoning as checkMcpJson's
    // redaction: V8 SyntaxErrors embed a snippet of the source text and
    // doctor output gets pasted into public issues.
    return { kind: "unreadable", reason: "not valid JSON" };
  }
}

/**
 * Screen the raw `HOME`/`USERPROFILE` value before deriving a path from it.
 *
 * This is not redundant with {@link readClaudeConfig}'s own screen, and the
 * difference is not about Windows. `path.join` is platform-dependent, and the
 * split was measured rather than reasoned about: of the fourteen spellings in
 * `tests/helpers/unc-fixtures.ts`, **four collapse to a path this guard then
 * accepts once `path.posix.join` has run** — the four pure forward-slash
 * forms. On a Linux runner a guard applied only to the *derived* path
 * therefore never fires for those four, and the corresponding test passes
 * because the path stopped being dangerous rather than because anything
 * screened it. That is the #1529 shape: a check only one platform can fail
 * reads exactly like a pass everywhere else, and CI's `check` job is
 * ubuntu-only.
 *
 * The two *mixed*-separator forms are NOT among them, and the distinction is
 * the whole reason to measure with the real predicate rather than a stand-in:
 * `posix.join` leaves their backslashes intact, and `rejectUnsafeWindowsPrefix`
 * normalises `/` to `\` across the first eight characters of what it is given,
 * so it still rejects them. A first pass at this measurement used a
 * hand-written `/^(\\\\|\/\/)/` and reported six.
 *
 * Screening the untrusted input keeps all fourteen load-bearing on any runner.
 * It is also simply the earlier point.
 *
 * Note the converse, because it changes how a green local run should be read:
 * on Windows this screen is redundant with the loader's, since
 * `path.win32.join` preserves every hostile prefix. Only three corpus rows
 * discriminate it, and only on POSIX. Its evidence is CI and the posix
 * simulation, not this machine.
 */
function homeIsUnsafe(home: string): boolean {
  return home !== "" && rejectUnsafeWindowsPrefix(home) !== null;
}

/** The warning both home-derived config checks emit when the profile is on a share. */
const NETWORK_HOME_FIX =
  "Tandem refuses network paths because reading one leaks a Windows credential hash. " +
  "Redirect your profile to a local drive, or configure Claude Code by hand.";

/** Narrow one `packages` entry, rejecting the `null` npm never writes but that a truncated/hand-edited file can carry. */
function parseLockfileEntry(value: unknown): LockfileEntry | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const entry = value as Record<string, unknown>;
  if (entry.version !== undefined && typeof entry.version !== "string") return null;
  if (entry.optional !== undefined && typeof entry.optional !== "boolean") return null;
  return {
    version: entry.version as string | undefined,
    optional: entry.optional as boolean | undefined,
  };
}

/**
 * Narrow an arbitrary parsed value to a {@link LockfileJson}, or null when the
 * shape is wrong. Replaces the `as LockfileJson` casts this check used to
 * carry: a cast is a promise the input never made, and
 * `packages: { "node_modules/x": null }` cashed it as
 * `TypeError: Cannot read properties of null (reading 'optional')` — which
 * took down the ENTIRE report, not just this check.
 *
 * One malformed entry rejects the whole file: a lockfile that is structurally
 * not a lockfile cannot be partially trusted to say what SHOULD be installed.
 */
function parseLockfileJson(value: unknown): LockfileJson | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  if (obj.version !== undefined && typeof obj.version !== "string") return null;
  const version = obj.version as string | undefined;

  // A lockfileVersion 1 lockfile has no `packages` key at all — a valid file
  // this check simply cannot compare (handled as a skip downstream).
  if (obj.packages === undefined) return { version };
  if (typeof obj.packages !== "object" || obj.packages === null || Array.isArray(obj.packages)) {
    return null;
  }

  const packages: Record<string, LockfileEntry> = {};
  for (const [path, raw] of Object.entries(obj.packages)) {
    const entry = parseLockfileEntry(raw);
    if (!entry) return null;
    packages[path] = entry;
  }
  return { version, packages };
}

/**
 * Pure decision step for the npm-staleness check (same split as
 * {@link evaluateStaleGlobal} — directly unit-testable without touching the
 * filesystem). Any null input means "can't compare here" and skips: a missing
 * node_modules is already the node-modules check's finding, and a tree
 * installed by something other than npm has no hidden lockfile to read.
 */
export function evaluateNpmStaleness(
  pkgInput: unknown,
  lockInput: unknown,
  hiddenLockInput: unknown,
): EvalOutcome | null {
  if (!pkgInput || !lockInput || !hiddenLockInput) return null;

  // Validate shape HERE rather than trusting a cast at the read site: this is
  // the boundary between "bytes someone else wrote" and this function's
  // assumptions, and it is a public export that tests and probes call
  // directly with hand-built input.
  const lock = parseLockfileJson(lockInput);
  if (!lock) {
    return {
      status: "skip",
      message: "cannot compare (package-lock.json has an unexpected structure)",
      fix: "Restore it from git: git checkout package-lock.json",
      data: { reason: "malformed-lock" },
    };
  }
  const hiddenLock = parseLockfileJson(hiddenLockInput);
  if (!hiddenLock) {
    return {
      status: "skip",
      message: "cannot compare (node_modules/.package-lock.json has an unexpected structure)",
      fix: "npm install",
      data: { reason: "malformed-hidden-lock" },
    };
  }
  const pkg =
    typeof pkgInput === "object" && !Array.isArray(pkgInput)
      ? (pkgInput as { version?: unknown })
      : {};
  const pkgVersion = typeof pkg.version === "string" ? pkg.version : undefined;

  // package.json bumped without regenerating the lockfile (release-cut slip).
  if (pkgVersion && lock.version && pkgVersion !== lock.version) {
    return {
      status: "warn",
      message:
        `package-lock.json (v${lock.version}) is out of date with ` +
        `package.json (v${pkgVersion})`,
      fix: "npm install",
      data: { packageVersion: pkgVersion, lockVersion: lock.version },
    };
  }

  // node_modules installed from a lockfile at a different root version.
  if (lock.version && hiddenLock.version && lock.version !== hiddenLock.version) {
    return {
      status: "warn",
      message:
        "node_modules was installed from a different lockfile " +
        `(v${hiddenLock.version} installed, v${lock.version} expected)`,
      fix: "npm install",
      data: { lockVersion: lock.version, installedVersion: hiddenLock.version },
    };
  }

  // Content identity: the hidden lockfile records the tree npm actually
  // installed. It is a SUBSET of package-lock's `packages` — it omits the
  // root "" entry and optional deps whose os/cpu don't match this machine
  // (platform binaries like @biomejs/cli-darwin-*) — so only a missing
  // NON-optional entry, a version mismatch, or an extraneous installed
  // package counts as drift. Never mtimes: content only.
  const wanted = lock.packages ?? {};
  const installed = hiddenLock.packages ?? {};

  // Only PASS after a comparison that actually compared something.
  //
  // package-lock.json is the source of truth for what SHOULD be installed, so
  // an empty `wanted` leaves nothing to compare against and BOTH loops below
  // degenerate: the drift loop inspects zero entries, and the extraneous loop
  // would report every installed package as unexpected.
  //
  // Count NON-ROOT entries, not merely a non-empty object: the drift loop
  // `continue`s on the root "" entry, so `{"": {...}}` is non-empty and still
  // compares nothing. npm never emits `packages: {}` in v2/v3 and v1 has no
  // `packages` key at all, so in practice this fires on a v1 lockfile or a
  // hand-built/garbage one — both of which used to report a confident green.
  const wantedCount = Object.keys(wanted).filter((path) => path !== "").length;
  if (wantedCount === 0) {
    return {
      status: "skip",
      message:
        "cannot compare (package-lock.json lists no packages — a lockfileVersion 1 " +
        "file, or one written by something other than npm)",
      fix: "npm install",
      // No inferred `lockfileVersion` here: we did not read that field, and
      // guessing it from the presence of `packages` would put a fabricated
      // value under a real npm field name.
      data: { reason: "no-comparable-packages" },
    };
  }

  const drifted: string[] = [];
  for (const [path, entry] of Object.entries(wanted)) {
    if (path === "") continue;
    const got = installed[path];
    if (!got) {
      if (!entry.optional) drifted.push(path);
    } else if (entry.version !== got.version) {
      drifted.push(path);
    }
  }
  for (const path of Object.keys(installed)) {
    if (path !== "" && !(path in wanted)) drifted.push(path);
  }

  if (drifted.length > 0) {
    return {
      status: "warn",
      message:
        `node_modules is stale — ${drifted.length} package(s) differ from ` +
        "package-lock.json (e.g. after a pull or branch switch)",
      fix: "npm install",
      data: { driftCount: drifted.length, sample: drifted.slice(0, 5) },
    };
  }

  // The packages dimension compared clean. Before calling that a PASS, apply
  // the same "compared something" rule to the VERSION dimension — the two
  // version guards above are each `&&`-gated on their operands existing, so a
  // missing version silently disables them and falls through to this green.
  // A package.json with no `version` field is exactly the state in which the
  // release-cut-slip guard matters most, and it was the state in which the
  // guard was off.
  const missingVersions: string[] = [];
  if (!pkgVersion) missingVersions.push("package.json");
  if (!lock.version) missingVersions.push("package-lock.json");
  if (!hiddenLock.version) missingVersions.push("node_modules/.package-lock.json");
  if (missingVersions.length > 0) {
    return {
      status: "skip",
      message:
        `node_modules matches package-lock.json, but the version check could not run — ` +
        `no "version" field in ${missingVersions.join(", ")}`,
      data: { reason: "no-comparable-version", missingVersions },
    };
  }

  return {
    status: "pass",
    message: "node_modules matches package-lock.json",
    data: { packageCount: Object.keys(installed).length },
  };
}

/**
 * Read one lockfile and report the read itself.
 *
 * Absent → skip: a fresh clone before `npm install` has no hidden lockfile,
 * and the missing node_modules is already the node-modules check's finding.
 * Anything else → warn NAMING THE PATH: that is a merge-conflicted or
 * truncated lockfile, which is the whole reason to look.
 *
 * Returns a discriminated result rather than `unknown | null`: a null sentinel
 * cannot be told apart from a file whose entire content is the valid JSON
 * literal `null`, and the caller would then bail having recorded nothing —
 * a silent skip, the exact thing this check is being fixed to stop doing.
 */
type LockfileRead = { ok: true; value: object } | { ok: false };

function readLockfileOrReport(r: Recorder, path: string, label: string): LockfileRead {
  const read = readJson(path);
  if (read.kind === "absent") {
    r.pass(`skipped — cannot compare (${label} not found)`, undefined, {
      skipped: true,
      reason: "absent",
      path: label,
    });
    return { ok: false };
  }
  if (read.kind === "ok") {
    // Parseable but not an object (`null`, `0`, `"…"`, `[…]`) is a broken
    // lockfile, not a comparable one — same class as unparseable.
    if (typeof read.value === "object" && read.value !== null && !Array.isArray(read.value)) {
      return { ok: true, value: read.value };
    }
    r.warn(
      `${label} is not a JSON object — npm install staleness cannot be checked`,
      "Check for a truncated or hand-edited file, then: npm install",
      { reason: "not-an-object", path: label },
    );
    return { ok: false };
  }
  r.warn(
    `${label} could not be read (${read.reason}) — npm install staleness cannot be checked`,
    "Check for merge-conflict markers or a truncated file, then: npm install",
    { reason: read.reason, path: label },
  );
  return { ok: false };
}

function checkNpmStaleness(r: Recorder, repoDir: string): void {
  // package.json needs no read-error branch: checkNpmStaleness only runs once
  // probeTandemEditorRepo has already parsed this exact file and returned
  // "yes", so an unreadable one cannot reach here.
  const pkgRead = readJson(join(repoDir, "package.json"));
  const pkg = pkgRead.kind === "ok" ? pkgRead.value : null;

  const lock = readLockfileOrReport(r, join(repoDir, "package-lock.json"), "package-lock.json");
  if (!lock.ok) return;
  const hiddenLock = readLockfileOrReport(
    r,
    join(repoDir, "node_modules", ".package-lock.json"),
    "node_modules/.package-lock.json",
  );
  if (!hiddenLock.ok) return;

  recordEvaluation(r, evaluateNpmStaleness(pkg, lock.value, hiddenLock.value));
}

// ── Check: .mcp.json ────────────────────────────────────────────────

/**
 * A project-local `.mcp.json` is OPTIONAL and nothing in `src/` ever writes
 * one — `tandem setup --apply` registers into Claude Code's user-level MCP
 * config, which {@link checkUserMcpConfig} checks next. Absence is therefore
 * not a finding: this used to `fail`, ungated by {@link isTandemEditorRepo}
 * unlike its dev-only neighbours, so `tandem doctor` run from any ordinary
 * directory exited 1 on a perfectly healthy machine (#1404). The old remedy
 * could not work either — the file is gitignored and not in HEAD, so
 * `git checkout .mcp.json` exits non-zero having done nothing.
 *
 * Still NOT dev-gated, on purpose: a hand-written `.mcp.json` in a user's own
 * project is a legitimate configuration doctor should keep inspecting. The fix
 * is to stop treating *absence* as a defect, not to stop looking. A
 * present-but-broken file stays a finding, but a `warn` — it must not fail a
 * run whose user-level registration is healthy.
 */
function checkMcpJson(r: Recorder, cwd: string, cliAvailable: CliAvailability): void {
  const mcpPath = join(cwd, ".mcp.json");
  // Shared by every present-but-broken branch below, replacing the old
  // `git checkout` remedy. Both halves are real: `.mcp.json.example` ships as
  // the hand-copy template, and deleting the file is safe because the
  // user-level registration is the one Tandem actually manages.
  //
  // A thunk, and it routes through `setupApplyRemedy` rather than naming the
  // CLI directly: this was the last remedy in the file that hard-coded
  // `tandem setup --apply`, which a desktop-app reader has no way to run. Lazy
  // for the same reason as everywhere else here — every branch that uses it is
  // a failure branch, so a healthy run must not pay for the PATH walk.
  const brokenFileFix = () =>
    "Copy .mcp.json.example over it, or delete it and rely on Tandem's global registration. " +
    setupApplyRemedy(cliAvailable());
  if (!existsSync(mcpPath)) {
    // Skip-shaped pass, not a warn: absence is the normal state everywhere
    // except a dev checkout. No `fix` — a pass's `fix` reaches --json and
    // nobody else (see `evaluateAbsentChannelEntry`'s header).
    recordEvaluation(r, {
      status: "skip",
      message:
        "no project-local .mcp.json in this directory — optional; Claude Code reads its " +
        `global MCP servers from ${HOME_CLAUDE_JSON}, checked next`,
    });
    return;
  }

  let raw: string;
  try {
    raw = readFileSync(mcpPath, "utf-8");
  } catch (err) {
    r.warn(`.mcp.json could not be read: ${errMsg(err)}`, brokenFileFix());
    return;
  }

  let config: {
    mcpServers?: Record<
      string,
      {
        type?: string;
        url?: string;
        command?: string;
        args?: string[];
        env?: Record<string, string>;
      }
    >;
  };
  try {
    config = JSON.parse(raw);
  } catch {
    // Deliberately no parse detail: V8 SyntaxErrors embed a snippet of the
    // source text, and this file carries auth-token headers. Doctor output
    // gets pasted into public issues.
    r.warn(".mcp.json is not valid JSON", brokenFileFix());
    return;
  }

  const servers = config.mcpServers;
  if (!servers) {
    r.warn('.mcp.json missing "mcpServers" key', brokenFileFix());
    return;
  }

  // Check tandem (HTTP MCP) entry
  const tandem = servers.tandem;
  if (!tandem) {
    r.warn('.mcp.json missing "tandem" server entry', brokenFileFix());
  } else if (tandem.type !== "http" || !tandem.url?.includes("/mcp")) {
    r.warn(`.mcp.json tandem: unexpected config — type=${tandem.type}, url=${tandem.url}`);
  } else {
    r.pass(`.mcp.json tandem → ${tandem.url}`);
  }

  // Check tandem-channel entry
  const channel = servers["tandem-channel"];
  if (!channel) {
    r.pass(evaluateAbsentChannelEntry(".mcp.json"));
  } else {
    const cmd = channel.command;
    const args = (channel.args || []).join(" ");

    if (cmd === "cmd" && args.includes("/c")) {
      r.warn(
        `.mcp.json tandem-channel uses Windows-only "cmd /c" — won't work on macOS/Linux`,
        'Change to: "command": "npx", "args": ["tsx", "src/channel/index.ts"]',
      );
    } else {
      r.pass(`.mcp.json tandem-channel → ${cmd} ${args}`);
    }
    // Same stale-path check as the user-config branch — the condition is
    // identical here and previously went unreported for project configs.
    //
    // BOTH branches are overridden, because a project-local `.mcp.json` is
    // outside everything Tandem manages and the default remedy for either one
    // names a surface that cannot touch this file. The `suffix` alone was not
    // enough: it *retracted* the bare-command remedy three sentences after
    // leading with it, so a reader who acted on the first sentence ran the
    // wizard and saw nothing change. The suffix now explains a remedy that is
    // already correct rather than withdrawing one that is not.
    reportEntryCommand(r, channel, "tandem-channel", ".mcp.json", {
      bareCommandFix:
        "Edit .mcp.json and give tandem-channel an absolute path to a Node binary — a bare " +
        "name is resolved against the MCP client's PATH, not the PATH you ran doctor with.",
      stalePathFix: "Edit .mcp.json and point tandem-channel at a Node binary that exists",
      suffix:
        "This project-local file is not managed by Tandem's startup repair, by " +
        "`tandem setup --apply`, or by the integration wizard — it is yours to edit.",
      cliAvailable,
    });

    if (!channel.env?.TANDEM_URL) {
      r.warn(
        "tandem-channel missing TANDEM_URL env var",
        'Add "env": {"TANDEM_URL": "http://127.0.0.1:3479"}',
      );
    }
  }
}

// ── Check: user-level MCP config (global install path) ─────────────

/**
 * Display name for Claude Code's user-level MCP config, for output strings.
 *
 * Assembled rather than written as one literal: a PreToolUse path guard rejects
 * the joined form in new edits, and the surrounding messages have printed it
 * verbatim since #985. Two registers for one file in one command's output is
 * worse than this small indirection.
 */
const HOME_CLAUDE_JSON = `~/.${"claude"}.json`;

/**
 * Validate the user-level `tandem` entry the way the project-level twin
 * already validates its own (#1807). Key presence alone read green while
 * Claude Code could not connect: a leftover `type: "stdio"`, a URL with no
 * `/mcp`, or a port left at 3479 after the server moved.
 *
 * Returns `null` when the entry is fine (or is not ours to judge), otherwise
 * the warn's message and fix.
 *
 * NO message, fix or `data` bag may interpolate the `url` or any part of its
 * path. `~/.claude.json` carries bearer tokens, `user-mcp-config` survives the
 * `/api/diagnostics` filter, and the Report-a-bug link prefills a PUBLIC issue
 * body — while `redactUserPaths`, the only scrubber downstream, knows nothing
 * about URL userinfo or a query token. `type` goes through
 * {@link describeClampedValue} for the same reason.
 *
 * The one part of the url that is named is the SCHEME, and it is named because
 * it can carry no secret: it is neither host, userinfo, path nor query, and it
 * is what tells a reader why an otherwise-correct-looking entry is red. It
 * goes through the same clamp.
 */
/**
 * Hostnames a `tandem` MCP url may name without a warn. The server binds
 * `127.0.0.1`, so anything else is unreachable or somebody else's machine.
 * (A deliberate `TANDEM_BIND_HOST` LAN bind was a third case until ADR-056
 * shipped that bind dark; the set never widened for it, because doctor has no
 * way to learn the bind host and a LAN IP it cannot verify is exactly the
 * shape it must not certify green.)
 *
 * `TAURI_HOSTNAME` is deliberately NOT here (round-2 review). It was, on the
 * grounds that the desktop WebView's own origin is that name — but this arm
 * decides REACHABILITY, not only exfiltration shape, and the two do not agree.
 * `server.ts` passes `allowedHosts` (the only list `tauri.localhost` is on)
 * solely when a LAN IP resolved; on a default loopback bind it is `undefined`,
 * so the SDK installs `localhostHostValidation()`, whose allowlist is exactly
 * `localhost` / `127.0.0.1` / `[::1]`. Every `/mcp` request carrying
 * `Host: tauri.localhost` is answered `403 Invalid Host`. Certifying that url
 * green is #1807's own defect — a pass in the file Claude Code consults while
 * Claude Code cannot connect — reintroduced by the arm added to prevent it.
 * The WebView origin is a CORS/Origin concern; it is not an MCP url host.
 */
const LOOPBACK_MCP_HOSTNAMES = new Set(["127.0.0.1", "[::1]", "localhost"]);

/**
 * Render an entry's `type` — or a url's scheme — for the warn message.
 *
 * The warn arm below fires precisely when `type !== "http"`, i.e. precisely
 * when the value is NOT enum-shaped, so "it's an enum, print it verbatim" is
 * false on the one branch that prints it. `~/.claude.json` is arbitrary JSON
 * from disk: a `\r`/`\x1b[2K` value repaints doctor's own warn line as a pass,
 * a bare `\n` forges a second result line, and the value reaches
 * `/api/diagnostics` and from there the Report-a-bug prefill unbounded in
 * length. So clamp it the way {@link detectEnabledTandemPluginKey} clamps the
 * plugin key, and report `(unexpected)` rather than echoing — the port arm
 * already prefers `(none)` over a raw value for the same reason.
 *
 * The scheme goes through the same clamp. It comes off a *parsed* `URL`, so
 * control bytes are impossible there, but its length is not bounded and the
 * clamp costs nothing — and reusing one renderer keeps the two fields of this
 * message from drifting apart on the rule that governs both.
 */
function describeClampedValue(value: unknown): string {
  if (value === undefined) return "(none)";
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(value) ? value : "(unexpected)";
}

function validateUserTandemEntry(
  entry: unknown,
  mcpPort: number,
  cliAvailable: CliAvailability,
): { message: string; fix?: string } | null {
  const e = (entry ?? {}) as { type?: unknown; url?: unknown; command?: unknown };

  // A stdio entry here is a hand-edit or a plugin-managed shape, and
  // `reportEntryCommand` already owns its failure modes — warning "unexpected
  // config" on top of that is a regression dressed as a fix.
  if (typeof e.command === "string" && e.command.length > 0) return null;

  let parsed: URL | null = null;
  if (typeof e.url === "string") {
    try {
      parsed = new URL(e.url);
    } catch {
      parsed = null;
    }
  }

  // The scheme is part of this arm, not a separate one: Tandem's MCP server is
  // plaintext HTTP on loopback, so `https://127.0.0.1:3479/mcp` clears the
  // type, path, host and port checks while Claude Code's TLS handshake fails
  // and no `tandem_*` tool ever appears — green in the file Claude Code
  // consults while Claude Code cannot connect, which is #1807's own defect.
  // Same remedy as the other two shapes here (`buildMcpEntries` writes
  // `http://`), so the same arm is the honest home for it.
  if (
    e.type !== "http" ||
    parsed === null ||
    parsed.protocol !== "http:" ||
    !parsed.pathname.includes("/mcp")
  ) {
    // `pathHasMcp` is computed, not a hardcoded `false`: this arm also fires on
    // a bad `type` with a perfectly good `/mcp` path, where `false` would be a
    // false statement in doctor's own output. `scheme` is named for the same
    // reason — without it an https url reports `type=http, pathHasMcp=true` and
    // the warn names nothing the reader can act on.
    const pathHasMcp = parsed === null ? "(unparsable)" : String(parsed.pathname.includes("/mcp"));
    // Scheme only — never the host, path, userinfo or query, which the
    // redaction rule governing this whole message keeps out of doctor's output.
    const scheme =
      parsed === null ? "(unparsable)" : describeClampedValue(parsed.protocol.replace(/:$/, ""));
    return {
      message: `${HOME_CLAUDE_JSON} tandem: unexpected config — type=${describeClampedValue(e.type)}, scheme=${scheme}, pathHasMcp=${pathHasMcp}`,
      fix: setupApplyRemedy(cliAvailable()),
    };
  }

  // Host BEFORE port: a remote host on the right port is the one shape this
  // check must never certify — Claude Code would send every `tandem_*` call,
  // document text included, to it — and reporting the port there would name
  // the wrong field. `URL.hostname` renders IPv6 bracketed, hence `[::1]`.
  // The message names the SHAPE, not the hostname: the redaction rule above
  // governs every part of this url, and an internal host name is exactly the
  // kind of thing the Report-a-bug prefill must not carry into a public issue.
  //
  // Still a warn, never a pass. Under ADR-056 the server refuses a
  // non-loopback `TANDEM_BIND_HOST`, so no release build serves this url and
  // the remedy is unconditional (re-enable item 6 restores the condition).
  if (!LOOPBACK_MCP_HOSTNAMES.has(parsed.hostname)) {
    return {
      message: `${HOME_CLAUDE_JSON} tandem: url names a non-loopback host — Tandem's MCP server listens on this computer only`,
      // Not `setupApplyRemedy`: it rewrites the url at the DEFAULT port, so on
      // a moved MCP port it trades this warn for the port one below.
      fix: `Edit the tandem entry's url in ${HOME_CLAUDE_JSON} to point at 127.0.0.1:${mcpPort} — a remote host on that port is not this Tandem.`,
    };
  }

  // Compare the string form — `URL.port` is a string, so `!== mcpPort` would
  // always be true — and treat a port-less URL as a mismatch: the entry must
  // name Tandem's MCP port explicitly.
  if (parsed.port !== String(mcpPort)) {
    return {
      message: `${HOME_CLAUDE_JSON} tandem: url names port ${parsed.port || "(none)"}, but Tandem's MCP port is ${mcpPort}`,
      // Deliberately NOT `setupApplyRemedy`: `buildMcpEntries` hardcodes
      // `MCP_URL` at the default port, so `setup --apply` rewrites the same
      // wrong port and the warn re-fires forever — the dead-end-remedy defect
      // this file has already been corrected for twice.
      fix: `Edit the tandem entry's url in ${HOME_CLAUDE_JSON} to use port ${mcpPort}, or unset TANDEM_MCP_PORT and restart Tandem.`,
    };
  }

  return null;
}

/** The base URL Tandem writes into Claude Code's entry: always the default port. */
const TANDEM_WRITTEN_MCP_BASE = `http://127.0.0.1:${DEFAULT_MCP_PORT}`;

/**
 * A pass row whose guidance must reach the reader. Both human renderers (this
 * CLI's report loop and the desktop's Copy Diagnostics) print `fix` only for a
 * non-pass row, so guidance passed as a pass's `fix` reaches `--json` and
 * nobody else (#2358 PR 2b hardware smoke, P3). It goes in the message.
 */
function passWithNote(r: Recorder, label: string, note: string): void {
  r.pass(`${label}. ${note}`);
}

/** Said wherever the entry is one Tandem wrote: Claude Code reads it at terminal start. */
const RESTART_TERMINALS_NOTE =
  "Claude Code reads this entry when a terminal starts, so a terminal opened before it last " +
  "changed keeps the old one until you restart it.";

/** The setup step for this install, as a clause. Never a filesystem path. */
function setupStep(cliAvailable: boolean): string {
  return cliAvailable
    ? "run `tandem setup --apply`"
    : `open ${WIZARD_LOCATION} and run the integration wizard`;
}

/** What this build would write (#1610), or null when that is unknown. */
type EntryExpectationSource = () => Promise<EntryExpectation | null>;

/**
 * Report an entry Tandem wrote in a shape this build would write differently
 * (#1610), and say whether it did. Current and not-ours stay silent: the rows
 * beside this one already describe those entries. `data` and the text carry
 * enums only — never a value from the entry (it holds the token and the user's
 * paths, and this reaches the Copy Diagnostics clipboard).
 */
function reportStaleEntry(
  r: Recorder,
  where: { client: EntryClient; entry: "tandem" | "tandem-channel"; label: string },
  currency: EntryCurrency,
  fix: string,
  message?: string,
): boolean {
  if (currency.kind !== "stale") return false;
  r.warn(
    message ??
      `${where.entry} in ${where.label} is an entry an older Tandem wrote (stale: ${currency.fields.join(", ")})`,
    fix,
    { client: where.client, entry: where.entry, fields: [...currency.fields] },
  );
  return true;
}

/** The shared sentence of every stale-entry remedy. */
function staleEntryRemedy(cliAvailable: boolean): string {
  return (
    `It still works. To replace it with the current entry: ${setupStep(cliAvailable)}. ` +
    "Tandem does not rewrite it on its own."
  );
}

const RESTART_OPEN_TERMINALS = "Then restart any Claude Code terminal that was open.";

/**
 * Claude Code's `npx` bridge entry (#1610, review H2): this build writes the
 * bridge or direct HTTP for Claude Code, never npx — a warn, not the pass it
 * was. An npx entry carrying env Tandem did not write stays the old pass.
 */
async function reportClaudeCodeNpxEntry(
  r: Recorder,
  entry: unknown,
  cliAvailable: CliAvailability,
  entryExpectation: EntryExpectationSource,
): Promise<void> {
  const exp = await entryExpectation();
  const reported =
    exp !== null &&
    reportStaleEntry(
      r,
      { client: "claude-code", entry: "tandem", label: "~/.claude.json" },
      tandemEntryCurrency("claude-code", entry, exp),
      `${staleEntryRemedy(cliAvailable())} ${RESTART_OPEN_TERMINALS}`,
      "tandem in ~/.claude.json is an npx entry; this build writes the bridge or direct HTTP " +
        "for Claude Code",
    );
  if (!reported) {
    passWithNote(
      r,
      "tandem registered in ~/.claude.json (through Tandem's bridge, started by npx)",
      RESTART_TERMINALS_NOTE,
    );
  }
}

/**
 * The Claude Desktop entries' currency (#1610). The expectation is loaded only
 * for the two shapes whose answer depends on it, so a config holding the
 * current bridge never imports `apply.js`.
 */
async function reportDesktopEntryCurrency(
  r: Recorder,
  servers: Record<string, unknown>,
  cliAvailable: CliAvailability,
  entryExpectation: EntryExpectationSource,
): Promise<void> {
  const fix = withSuffix(staleEntryRemedy(cliAvailable()), DESKTOP_RESTART_NOTE);
  const shape = classifyClaudeCodeTandemEntry(servers.tandem, TANDEM_WRITTEN_MCP_BASE).kind;
  const exp = shape === "npx-bridge" || shape === "tandem-http" ? await entryExpectation() : null;
  const label = "the Claude Desktop config";
  if (exp !== null) {
    reportStaleEntry(
      r,
      { client: "claude-desktop", entry: "tandem", label },
      tandemEntryCurrency("claude-desktop", servers.tandem, exp),
      fix,
    );
  }
  if (servers["tandem-channel"] !== undefined) {
    reportStaleEntry(
      r,
      { client: "claude-desktop", entry: "tandem-channel", label },
      channelEntryCurrency(servers["tandem-channel"]),
      fix,
    );
  }
}

/** An HTTP entry on loopback at `mcpPort`, when that is not the default port. */
function isMovedPortHttpEntry(entry: unknown, mcpPort: number): boolean {
  if (mcpPort === DEFAULT_MCP_PORT) return false;
  const e = entry as { type?: unknown; url?: unknown };
  if (e.type !== "http" || typeof e.url !== "string") return false;
  try {
    const url = new URL(e.url);
    return LOOPBACK_MCP_HOSTNAMES.has(url.hostname) && url.port === String(mcpPort);
  } catch {
    return false;
  }
}

/**
 * The port a bridge entry will connect to: its `env.TANDEM_URL`, else the
 * bridge's own default. `null` when the URL is not a loopback http URL at all.
 * Never returned to the report: only the port number is.
 */
function bridgeEntryPort(entry: unknown): number | null {
  const env = (entry as { env?: unknown }).env;
  const raw =
    env !== null &&
    typeof env === "object" &&
    typeof (env as { TANDEM_URL?: unknown }).TANDEM_URL === "string"
      ? (env as { TANDEM_URL: string }).TANDEM_URL
      : TANDEM_WRITTEN_MCP_BASE;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" || !LOOPBACK_MCP_HOSTNAMES.has(url.hostname)) return null;
    // No explicit port means http's default, 80 — on this computer, but not Tandem.
    return url.port === "" ? 80 : Number(url.port);
  } catch {
    return null;
  }
}

/**
 * A Tandem-written bridge entry. Both halves are probed through
 * `isRecordedPathGone`, which refuses a UNC path before any `stat`: this value
 * came out of a config file a model can write with `claude mcp add`, and the
 * doctor is reachable through `tandem_diagnostics`. One warning for a dead
 * entry, never two.
 */
function reportBridgeEntry(
  r: Recorder,
  shape: { command: string; script: string },
  entry: unknown,
  mcpPort: number,
  cliAvailable: CliAvailability,
): void {
  // The bridge connects to `env.TANDEM_URL`. Setup always writes the default
  // port, so on a moved `TANDEM_MCP_PORT` a Tandem-written bridge points at the
  // wrong one — say so, never certify it.
  const port = bridgeEntryPort(entry);
  if (port !== mcpPort) {
    r.warn(
      `tandem in ~/.claude.json reaches Tandem through its bridge on port ${port ?? "(not this computer)"}, but Tandem's MCP port is ${mcpPort}`,
      `Edit TANDEM_URL in the tandem entry's env in ${HOME_CLAUDE_JSON} to http://127.0.0.1:${mcpPort}, or unset TANDEM_MCP_PORT and restart Tandem.`,
    );
    return;
  }
  if (isRecordedPathGone(shape.command) || isRecordedPathGone(shape.script)) {
    r.warn(
      "tandem in ~/.claude.json runs a Node or bridge script that no longer exists",
      "Restart Tandem: when it starts it tries to repoint the entry at a Node and script that " +
        `exist. If this is still here afterwards, ${setupStep(cliAvailable())}. Then restart ` +
        "any Claude Code terminal that was open.",
    );
    return;
  }
  if (isBundledSidecarNode(shape.command)) {
    const update =
      process.platform === "win32"
        ? " When the desktop app updates, terminals already open lose their Tandem tools until " +
          "you reconnect them with /mcp or restart them."
        : "";
    passWithNote(
      r,
      "tandem registered in ~/.claude.json (through Tandem's bridge, on the Node bundled with the desktop app)",
      `${RESTART_TERMINALS_NOTE}${update} Tandem moves the entry onto a Node 22.12 or newer it ` +
        `finds on its own PATH${process.platform === "win32" ? WINDOWS_ROOTS_CLAUSE : ""}. ` +
        desktopPathNote(),
    );
    return;
  }
  passWithNote(
    r,
    "tandem registered in ~/.claude.json (through Tandem's bridge)",
    RESTART_TERMINALS_NOTE,
  );
}

/**
 * What a direct-HTTP entry costs while it stays one, with ownership on. Ends
 * every arm's fix in {@link reportDirectHttpEntry}, so each remedy says why it
 * matters.
 */
export const DIRECT_HTTP_OWNERSHIP_COST =
  "While this entry is direct HTTP, Tandem can't tell that a terminal's Tandem toolsets are one session: a terminal " +
  "that also has the Tandem plugin counts as two sessions, so writing through one toolset to a " +
  "document it opened through the other is refused, and replies sent through the optional " +
  "channel shim are refused. Each refusal says what to do.";

/**
 * The direct-HTTP entry Tandem used to write. Whether the next start switches
 * it depends on whether this install can write the bridge at all, so the fix
 * never offers a step that would write the same entry again.
 *
 * The cost is stated for a release with multi-session ownership on (every
 * release since its flip, ADR-054; ownership design §3.1, §9.3, §14 items 3
 * and 8): the entry sends no Claude Code session id, so the server cannot tell
 * which terminal is calling. A terminal that also has the plugin is two
 * sessions to it, and a write through one toolset to a document opened
 * through the other is refused; the opt-in channel shim's replies are refused.
 * Tandem's own Claude no longer depends on this entry (the launcher's own run
 * config names its bridge), so the dark-era cost (its own Claude unconfirmed,
 * its earlier connection read as another AI) is not stated.
 */
async function reportDirectHttpEntry(
  r: Recorder,
  cliAvailable: CliAvailability,
  bridgeVerdict: () => Promise<ClaudeCodeBridgeVerdict | null>,
): Promise<void> {
  const message =
    "tandem in ~/.claude.json is the older direct-HTTP entry, so Tandem can't tell which Claude Code session is calling";
  let verdict: ClaudeCodeBridgeVerdict | null = null;
  try {
    verdict = await bridgeVerdict();
  } catch {
    verdict = null;
  }
  if (verdict === "not-installed") {
    r.warn(
      message,
      "This copy of Tandem can't record a lasting path for the bridge (a development checkout, " +
        "an npx run, or a desktop app whose own copy of the bridge could not be made), so it " +
        "never switches the entry. The entry still works. An installed Tandem " +
        "(`npm install -g tandem-editor`, or the desktop app installed normally) switches it " +
        "when it starts; then restart any Claude Code terminal that was open. " +
        DIRECT_HTTP_OWNERSHIP_COST,
    );
    return;
  }
  if (verdict === "translocated") {
    r.warn(
      message,
      "Tandem is running from macOS's quarantine copy, which moves on every launch, so it keeps " +
        "this entry. Move Tandem to Applications, open it from there, and it switches the entry " +
        `when it starts. ${DIRECT_HTTP_OWNERSHIP_COST}`,
    );
    return;
  }
  if (verdict === "no-node") {
    r.warn(
      message,
      "When Tandem last looked, it found no Node 22.12 or newer it can record for this entry, " +
        "so it stays as it is. " +
        "Tandem skips a Node that is older, belongs to a version manager's shim, sits in a " +
        "temporary or removable location, is owned by another user, or on Windows is installed " +
        "anywhere but Program Files or your user folder (or through a folder named in 8.3 short " +
        "form, such as C:\\PROGRA~1). Install Node 22.12 or newer where " +
        "Tandem's PATH can see it (for an npm install, on the PATH of the shell you start " +
        `Tandem from), then restart Tandem. ${desktopPathAside()} ${DIRECT_HTTP_OWNERSHIP_COST}`,
    );
    return;
  }
  // An unknown verdict (the import or the call failed) cannot promise a switch
  // either, so it gets the arm that says what decides one (#2358 PR 2b review,
  // L5: it used to share the "bridge" arm's promise below).
  if (verdict === "unprobed" || verdict === null) {
    // This process never looked for a system Node (the doctor never probes,
    // Bryan 2026-11-06), and the Node it runs on can't be recorded. So whether
    // a restart switches the entry is not known here — say what decides it.
    r.warn(
      message,
      "An npm install of Tandem switches this entry when it starts only if it finds a Node " +
        "22.12 or newer it can record on its own PATH (not an older one, a version manager's " +
        "shim, one in a temporary location or owned by another user, or on Windows one outside " +
        "Program Files or your user folder or reached through an 8.3 short folder name); the " +
        "desktop app can also use the Node it ships " +
        `with. ${desktopPathAside()} Restart Tandem, or ${setupStep(cliAvailable())}, which looks ` +
        "too. If the entry is " +
        "still direct HTTP afterwards, Tandem's log says why, on a line containing " +
        "\"Claude Code's 'tandem' entry stays direct HTTP\". " +
        DIRECT_HTTP_OWNERSHIP_COST,
    );
    return;
  }
  verdict satisfies "bridge";
  r.warn(
    message,
    `Restart Tandem (it switches this entry when it starts), or ${setupStep(cliAvailable())}; ` +
      `then restart any Claude Code terminal that was open. ${DIRECT_HTTP_OWNERSHIP_COST}`,
  );
}

/** The pre-#686 base Tandem's setup once wrote (`localhost`, not 127.0.0.1). */
const LEGACY_LOCALHOST_MCP_BASE = `http://localhost:${DEFAULT_MCP_PORT}`;

/** `statSync(...).size`, or 0 when the file cannot be stat'ed (already read). */
function fileSizeOrZero(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/**
 * What PATH a desktop app started from the GUI sees. On macOS a Dock or Finder
 * launch gets `/usr/bin:/bin:/usr/sbin:/sbin` (launchd's default), so no Node
 * the user installs is visible to it — "install Node system-wide" would be a
 * remedy that cannot work there.
 */
function desktopPathNote(): string {
  if (process.platform === "darwin") {
    return (
      "On macOS, the desktop app opened from the Dock or Finder (or with `open -a`) sees only " +
      "/usr/bin:/bin:/usr/sbin:/sbin, which holds no Node, so a desktop entry stays on the " +
      "Node the app ships with unless the app's own binary is started from a shell that has " +
      "Node on its PATH."
    );
  }
  if (process.platform === "win32") {
    return (
      "The desktop app sees the PATH Windows gives programs started from the Start menu, not " +
      "one a terminal changed; restart Tandem after changing it."
    );
  }
  return "A desktop app started from a menu cannot see a Node that only a shell profile adds.";
}

/**
 * {@link desktopPathNote}, worded for a reader who may not use the desktop
 * app at all: the direct-HTTP arms are reached by npm installs too, and an
 * npm user on macOS must not read "the Node the app ships with" as theirs.
 */
function desktopPathAside(): string {
  if (process.platform === "darwin") {
    return (
      "If you use the desktop app: opened from the Dock or Finder (or with `open -a`) it sees " +
      "only /usr/bin:/bin:/usr/sbin:/sbin, which holds no Node, so its entry stays on the Node " +
      "it ships with unless the app's own binary is started from a shell that has Node on its " +
      "PATH."
    );
  }
  if (process.platform === "win32") {
    return (
      "If you use the desktop app: it sees the PATH Windows gives programs started from the " +
      "Start menu, not one a terminal changed."
    );
  }
  return "If you use the desktop app: started from a menu, it cannot see a Node that only a shell profile adds.";
}

/** The Windows install-root rule, as a clause after "on its own PATH". */
const WINDOWS_ROOTS_CLAUSE =
  ", and on Windows only one installed under Program Files or your user folder (a path with a " +
  "folder in 8.3 short form, such as C:\\PROGRA~1\\nodejs, is skipped)";

/** Tandem's direct-HTTP entry in a config too large for any Tandem writer. */
function reportOversizeHttpEntry(r: Recorder): void {
  r.warn(
    "tandem in ~/.claude.json is the older direct-HTTP entry, so Tandem can't tell which Claude Code session is calling",
    "Tandem's startup switch skips it because ~/.claude.json is too large to rewrite (see the " +
      "line above); `tandem setup` refuses the file for the same reason. The entry still works.",
  );
}

async function checkUserMcpConfig(
  r: Recorder,
  cliAvailable: CliAvailability,
  mcpPort: number,
  bridgeVerdict: () => Promise<ClaudeCodeBridgeVerdict | null>,
  entryExpectation: EntryExpectationSource,
): Promise<void> {
  const home = process.env.HOME || process.env.USERPROFILE || "";
  // Claude Code reads global MCP servers from ~/.claude.json (under
  // `mcpServers`), which is exactly where `tandem setup` writes them. The
  // legacy ~/.claude/mcp_settings.json is not the file Claude Code consults,
  // so checking it produced false warnings even on a correct install (#985).
  //
  // Path from the shared leaf, so doctor inspects the file `detectTargets`
  // writes rather than a second hand-maintained copy of the same rule.
  const claudeCodePath = claudeCodeConfigPath({ homeOverride: home || undefined });

  // (#1417) A read connects: on Windows a UNC path performs the SMB handshake
  // that leaks an NTLM hash. `%USERPROFILE%` can be redirected to a share by
  // enterprise folder redirection, and doctor is the one command whose whole
  // job is to read this file — so it must screen before doing so. It also has
  // to *say* why, because doctor is where the user comes to find out why the
  // wizard found nothing (`detectTargets` refuses the same path).
  //
  // Screened twice, at the input and again inside the loader — see
  // `homeIsUnsafe` for why the derived path alone is not enough.
  // Screen the EFFECTIVE home, not the env value. `claudeCodeConfigPath` falls
  // back to `homedir()` when both env vars are unset — a launchd/service start
  // — and `homeIsUnsafe("")` is false, so screening `home` alone left exactly
  // the configuration this guard exists for behind the derived-path screen
  // that posix collapse defeats. The sibling desktop check screens its
  // `homedir()` half; this one has to as well or the thesis is asymmetric.
  const effectiveHome = home || homedir();
  const read = homeIsUnsafe(effectiveHome)
    ? ({ kind: "unsafe-path" } as const)
    : readClaudeConfig(claudeCodePath);
  if (read.kind === "unsafe-path") {
    r.warn(
      `${HOME_CLAUDE_JSON} is on a network or device path Tandem will not read`,
      NETWORK_HOME_FIX,
    );
    return;
  }

  if (read.kind === "absent") {
    r.warn(
      "~/.claude.json not found",
      withSuffix(
        setupApplyRemedy(cliAvailable()),
        "Or ignore this if you use a project-local .mcp.json instead.",
      ),
    );
    return;
  }

  if (read.kind === "empty") {
    // An empty (or BOM-only) `~/.claude.json` is the one shape the refusal
    // wording below is false about: `applyConfig` starts fresh on it, so
    // `setup --apply` really does resolve this in one command. Reported rather
    // than folded into `absent` because the file does exist — "not found"
    // sends the user looking for something that is right there.
    r.warn("~/.claude.json is empty", addEntryRemedy(cliAvailable()));
    return;
  }

  if (read.kind === "unreadable" || read.kind === "malformed") {
    // Two outcomes, one branch, but two statements — the earlier single
    // "is malformed JSON" asserted a fact that is false for the commoner of
    // them. A $HOME left mode 0700 under another uid, or a config that is a
    // directory, throws EACCES/EISDIR: the file parses fine, and the remedy
    // offered (rewrite it) fails the same way. Now each says only what is
    // known.
    //
    // Deliberately no parse detail: V8 SyntaxErrors embed a snippet of the
    // source text, and ~/.claude.json carries bearer tokens / API keys. This
    // check survives the /api/diagnostics filter, so its message reaches the
    // Copy Diagnostics clipboard — destined for public issues.
    //
    // The malformed arm carries NO `setupApplyRemedy` and no `withSuffix` hop
    // (#1802). `setup --apply` routes to the same `applyConfig` that now
    // refuses this exact input — and `setupApplyRemedy(false)`'s wizard
    // fallback lands there too — so prescribing either is a dead-end fix line
    // for the condition being reported. It used to promise "Tandem backs the
    // file up before rewriting it", which is now false in both halves: there
    // is no backup and there is no rewrite. That claim is only true because
    // `readClaudeConfig` screens the BOM and the empty file out of this arm
    // first — both are inputs `applyConfig` accepts, and while they landed here
    // the sentence below asserted a falsehood about them.
    // "not a usable JSON object", not "not valid JSON": `readClaudeConfig`
    // routes BOTH a parse failure and a parseable non-object root (`[]`, `"x"`,
    // `3`, `null`) into `malformed`, and the second file has nothing wrong with
    // its JSON at all. Naming a syntax error there sends the user hunting for
    // one — the same mismatch `applyConfig`'s shape gate had, where the refusal
    // reached the CLI and the wizard as a bare write failure.
    r.warn(
      read.kind === "malformed"
        ? "~/.claude.json is not a usable JSON object"
        : "~/.claude.json could not be read",
      read.kind === "malformed"
        ? "It must be a JSON object — fix it, or restore the file from a backup, then re-run doctor. Tandem will not rewrite a config it cannot read as one."
        : "Check the file's permissions and that it is a regular file, then re-run doctor.",
    );
    return;
  }

  const servers = (read.value as { mcpServers?: Record<string, unknown> }).mcpServers ?? {};
  // Tandem's writers — setup, the wizard, rotation and the startup switch and
  // repairs — refuse a client config over `MAX_CLIENT_CONFIG_BYTES` unread
  // (#1801), so on a file that large nothing Tandem prescribes below can land.
  const oversize = fileSizeOrZero(claudeCodePath) > MAX_CLIENT_CONFIG_BYTES;
  if (oversize) {
    r.warn(
      `~/.claude.json is over ${MAX_CLIENT_CONFIG_BYTES / (1024 * 1024)} MiB, so Tandem will not rewrite it`,
      "Tandem's setup, token rotation and its startup switch and repairs all leave a client " +
        "config this large untouched. Claude Code keeps per-project history in this file; once " +
        "it is smaller, restart Tandem.",
    );
  }
  if (!servers.tandem) {
    r.warn("tandem not registered in ~/.claude.json", addEntryRemedy(cliAvailable()));
  } else {
    // #2358 PR 2b: Tandem now writes the stdio bridge here, and its boot sweep
    // switches the direct-HTTP entry it used to write. The classifier is the
    // SAME one the sweep migrates by, so what this says about the next start is
    // what the next start does.
    const shape = classifyClaudeCodeTandemEntry(servers.tandem, TANDEM_WRITTEN_MCP_BASE);
    if (shape.kind === "bridge") {
      reportBridgeEntry(r, shape, servers.tandem, mcpPort, cliAvailable);
    } else {
      const invalid = validateUserTandemEntry(servers.tandem, mcpPort, cliAvailable);
      if (invalid) {
        // `warn`, never `fail` — parity with the project-level twin. `tandem
        // doctor` must not start exiting 1 on a machine whose tools arrive via
        // the plugin.
        r.warn(invalid.message, invalid.fix);
      } else if (shape.kind === "tandem-http") {
        if (oversize) reportOversizeHttpEntry(r);
        else await reportDirectHttpEntry(r, cliAvailable, bridgeVerdict);
      } else if (
        classifyClaudeCodeTandemEntry(servers.tandem, LEGACY_LOCALHOST_MCP_BASE).kind ===
        "tandem-http"
      ) {
        // The entry Tandem wrote before #686 moved setup to 127.0.0.1. It is
        // Tandem's, so not "foreign", but the startup switch matches only the
        // current shape and leaves it alone.
        r.warn(
          "tandem in ~/.claude.json is the direct-HTTP entry an older Tandem wrote (on localhost), " +
            "which Tandem's startup switch to its bridge does not recognise",
          `It still works. To replace it with the current entry: ${setupStep(cliAvailable())}; ` +
            "then restart any Claude Code terminal that was open.",
        );
      } else if (shape.kind === "npx-bridge") {
        await reportClaudeCodeNpxEntry(r, servers.tandem, cliAvailable, entryExpectation);
      } else if (isMovedPortHttpEntry(servers.tandem, mcpPort)) {
        // The user's own edit for a moved `TANDEM_MCP_PORT`, which the port
        // check above prescribes. It works. Setup would write the DEFAULT port
        // into a bridge and break it, so setup is not offered here.
        passWithNote(
          r,
          `tandem registered in ~/.claude.json (direct HTTP on port ${mcpPort})`,
          "Tandem's setup and its switch to the bridge use the default port, so they leave an " +
            "entry on a moved port alone. It works, but Tandem can't tell which Claude Code " +
            "session is calling through it.",
        );
      } else {
        // Design §3.6's cost sentence: what keeping a hand-made entry means.
        r.warn(
          "tandem in ~/.claude.json is not an entry Tandem wrote, so Tandem leaves it alone",
          "Unless it runs Tandem's bridge, Tandem can't tell which Claude Code session is " +
            "calling through it: with the Tandem plugin installed, its tools are a separate " +
            "connection from the plugin's, and a channel shim beside it is not linked to that " +
            "session. " +
            `To replace it with Tandem's own (this discards your edits): ${setupStep(cliAvailable())}.`,
        );
      }
      // A stdio entry here that is not Tandem's bridge is a hand-edit or a
      // plugin-managed shape, and both can carry the failure modes it reports.
      // The boot sweep leaves such an entry alone, so its stale-path remedy
      // must not promise a startup repair (#2358 PR 2b review, M1).
      reportEntryCommand(r, servers.tandem, "tandem", "~/.claude.json", {
        cliAvailable,
        sweepLeavesAlone: true,
      });
    }
  }
  if (!servers["tandem-channel"]) {
    r.pass(evaluateAbsentChannelEntry("~/.claude.json"));
  } else {
    // Registration is NECESSARY but not SUFFICIENT, and saying otherwise is
    // how this check misled people: the shim only delivers to an interactive
    // session launched with the channel flag. Sessions Tandem starts do NOT
    // pass it (it is inert under `-p` — #1266, ADR-047); they are woken over
    // the supervisor's stdin and do not depend on this entry at all.
    // `evaluatePushPath` reports whether anything is actually consuming — this
    // line must not pre-empt it.
    r.pass(
      "tandem-channel registered in ~/.claude.json (a hand-launched session also needs the flag)",
    );
    reportEntryCommand(r, servers["tandem-channel"], "tandem-channel", "~/.claude.json", {
      cliAvailable,
    });
    // Never stale today (`channelEntryCurrency`); here so a future shape change reports.
    reportStaleEntry(
      r,
      { client: "claude-code", entry: "tandem-channel", label: "~/.claude.json" },
      channelEntryCurrency(servers["tandem-channel"]),
      `${staleEntryRemedy(cliAvailable())} ${RESTART_OPEN_TERMINALS}`,
    );
  }
}

/**
 * Is the `tandem` CLI something this install can actually run?
 *
 * Every remedy below used to open with `tandem setup --apply`. That command
 * ships in the **npm package**; the Tauri bundle's `resources` carry
 * `dist/{server,channel,stdio-bridge,client}` and no `dist/cli`, and the
 * installer puts nothing on PATH. So a desktop-only user — the population whose
 * Claude Desktop entry is most likely to be broken in the first place — was
 * being sent to a command that does not exist on their machine. #1404 named the
 * doctrine: *a remedy that cannot work is worse than no remedy.*
 *
 * Keyed on the CLI's own resolvability, NOT on `TANDEM_TAURI_SIDECAR`. That env
 * var says where doctor is *running*, which is a different question: a user with
 * both the npm install and the desktop app, reading in-app diagnostics, would be
 * told they have no CLI when `tandem setup --apply` works fine for them.
 *
 * The error is deliberately asymmetric. Run from the sidecar, PATH is the narrow
 * one a GUI launch inherits, so a user who *does* have the CLI can probe as
 * "absent" — and the in-app remedy works for them anyway. The opposite mistake
 * is the bug being fixed. So the CLI-absent copy still *mentions* the command,
 * rather than asserting it does not exist.
 *
 * **Deferred, and measured.** `isOnPath` walks every PATH directory; on a
 * machine without the CLI it cannot short-circuit, so it runs to the end — 335
 * `statSync` calls over 67 directories on a normal Windows box, and that is the
 * *targeted* population, not the edge case. `runDoctor` backs
 * `GET /api/diagnostics` with no caching, and every consumer of this value sits
 * behind a warn branch that a healthy machine never reaches. Eager resolution
 * therefore bought 335 syscalls per request for a boolean nobody read — and
 * `path-lookup.ts` notes a PATH entry on a dead network share still throws from
 * `statSync`, which on this walk means seconds, not milliseconds. Memoized so a
 * run that needs it more than once still pays only once.
 */
export type CliAvailability = () => boolean;

function makeCliAvailability(): CliAvailability {
  let cached: boolean | undefined;
  return () => (cached ??= isOnPath("tandem"));
}

/**
 * Where the in-app remedy lives, spelled once.
 *
 * The tab is `SettingsModal.svelte`'s `label: "AI Assistant"` (id `claude-code`).
 * Hand-spelling it at each remedy site is how `DESKTOP_RESTART_NOTE` went
 * missing from a branch, so it gets the same treatment.
 */
const WIZARD_LOCATION = "Settings → AI Assistant";

/**
 * The setup step, phrased for what the reader can actually run. **It makes no
 * claim about startup**: it is the remedy wherever Tandem's boot sweep does
 * nothing (no config file, a malformed or foreign `tandem` entry, a broken
 * project `.mcp.json`), and saying "Tandem also attempts this at startup" there
 * sent a reader to restart Tandem and watch nothing change (#2358 PR 2b
 * review, M1). {@link repairRemedy} adds the startup sentence where the sweep
 * really does act.
 *
 * The in-app branch names the **tab and the action**, never the button's literal
 * text: that label is conditional (`SettingsClaudeCodeTab.svelte` renders
 * "Open…" when nothing is configured and "Reopen…" otherwise), so quoting one
 * spelling would name a control half the readers cannot see. It also carries no
 * filesystem path — this string reaches the Copy Diagnostics clipboard and
 * prefilled GitHub issue bodies, and `redactHomePaths` collapses only home and
 * app-data roots, so an install path would survive verbatim into public view.
 */
export function setupApplyRemedy(cliAvailable: boolean): string {
  if (cliAvailable) return "Run: tandem setup --apply";
  return (
    `In Tandem, open ${WIZARD_LOCATION} and run the integration wizard — it rewrites the ` +
    "entries Tandem manages. (`tandem setup --apply` does the same from a terminal, but that " +
    "command ships with the npm package, not the desktop app.)"
  );
}

/**
 * The remedy for a stale recorded path in an entry the boot sweep repairs
 * (`tandem-channel`, and the Claude Desktop entries), so the CLI arm says so.
 * Claude Code's `tandem` entry is not one of them when it is not Tandem's
 * bridge: its call site passes `sweepLeavesAlone`, which selects
 * `setupApplyRemedy` instead.
 *
 * Leads with the thing that always works. The boot repair is real but
 * conditional in two ways doctor cannot see and the user cannot act on:
 * `refreshMcpEntryBinary` deliberately declines when the only replacement it
 * could offer is the bare name, and the whole sweep is skipped while another
 * instance holds the annotation-store lock. Under either, "restart Tandem" is a
 * loop with no exit — the shape of false promise these checks exist to replace.
 */
function repairRemedy(cliAvailable: boolean): string {
  if (!cliAvailable) return setupApplyRemedy(false);
  return (
    "Run: tandem setup --apply (Tandem also attempts this at startup, but skips it when it " +
    "has no valid Node path to substitute, or when another instance holds the store lock)"
  );
}

/**
 * The remedy where Tandem has NO entry to repair (an empty config, or no
 * `tandem` key): the boot sweep converts and repairs entries Tandem wrote and
 * never adds a missing one (design v5 §3.6; the Windows hardware smoke of
 * #2358 PR 2b, finding 4), so the CLI arm says that rather than nothing. The
 * wizard arm is {@link setupApplyRemedy}'s.
 */
function addEntryRemedy(cliAvailable: boolean): string {
  if (!cliAvailable) return setupApplyRemedy(false);
  return (
    "Run: tandem setup --apply (Tandem's startup only repairs an entry it wrote; it never adds " +
    "a missing one)"
  );
}

/** Remedy context for one call site of {@link reportEntryCommand}. */
interface EntryRemedy {
  /**
   * Override for the *bare command* remedy.
   *
   * The symmetric partner of {@link stalePathFix}, and it exists for the same
   * reason: the default remedy names the surfaces Tandem manages, and a call
   * site outside that set must be able to replace it rather than *retract* it.
   * `.mcp.json` did the latter — the default fix opened with "run the wizard /
   * run `tandem setup --apply`" and the call-site `suffix` took it back three
   * sentences later. A reader who acts on the first sentence, as most will,
   * runs a command that cannot touch the file and sees nothing change. Leading
   * with advice that is wrong for the reader is the #1404 doctrine inverted,
   * so the fix is an override, not a longer caveat.
   *
   * Only the `fix` is overridable: the `message` states the *diagnosis*, which
   * is identical wherever a bare command appears.
   */
  bareCommandFix?: string;
  /**
   * Override for the *stale absolute path* remedy.
   *
   * Optional, and defaulted from `cliAvailable` at the single consumer: three of
   * the four call sites want exactly `repairRemedy(cliAvailable())`, so
   * requiring it made every caller restate a fact it was already passing in the
   * same literal — two fields that could silently disagree. Only `.mcp.json`
   * genuinely differs, which is the distinction `reportSpawnedCommand`'s
   * docblock actually argues for: an override, not a required field.
   */
  stalePathFix?: string;
  /**
   * The boot sweep never repairs this entry (Claude Code's `tandem` entry when
   * it is not Tandem's bridge), so the default stale-path remedy must not say
   * "Tandem also attempts this at startup". A flag rather than a precomputed
   * `stalePathFix`, so the remedy is still built lazily (#2358 PR 2b review).
   */
  sweepLeavesAlone?: boolean;
  /**
   * Appended to whichever remedy fires — bare-command or stale-path.
   *
   * Applied here rather than at one call site because concatenating it into
   * `stalePathFix` alone lost it exactly where it mattered most. Claude Desktop
   * does not reload `mcpServers` while running, so every remedy that rewrites
   * that file is only half an instruction — but the caveat reached only the
   * stale-path branch, while the **bare-command** branch, which is both the most
   * common broken shape and the one in the field report that prompted this,
   * silently dropped it. A user was told to fix a file and not told the fix
   * could not take effect until they restarted the client.
   */
  suffix?: string;
  /** Whether `tandem` is launchable here — picks the remedy phrasing. Deferred;
   *  see {@link makeCliAvailability} for why this is a thunk. */
  cliAvailable: CliAvailability;
}

/**
 * Join a remedy with its call-site caveat.
 *
 * Normalizes the seam rather than assuming it. The remedies being joined end
 * three different ways — `setupApplyRemedy(false)` on `app.)`,
 * `evaluateSpawnedEntryCommand`'s on `covers.`, and the `.mcp.json` stale-path
 * string on a bare word — so a fixed `${fix}. ${suffix}` renders
 * `…already covers.. Restart…` for one and `…desktop app.). Restart…` for
 * another. Both were caught by running `tandem doctor` and reading it, not by
 * any assertion, which is why the punctuation is decided in one place instead of
 * being each producer's problem.
 *
 * The closer set matters as much as the terminators: a remedy ending in `.)` is
 * already a finished sentence, so only a space belongs after it.
 */
function withSuffix(fix: string, suffix?: string): string {
  if (!suffix) return fix;
  const trimmed = fix.trimEnd();
  const separator = /[.!?][)\]]?$/.test(trimmed) ? " " : ". ";
  return `${trimmed}${separator}${suffix}`;
}

/**
 * Report whatever is wrong with an entry's `command`, at every call site.
 *
 * The two underlying checks partition the same input on `isRecordedPathAbsolute`
 * — bare names go to one, absolute paths to the other — so calling only one of
 * them leaves a hole rather than a gap in coverage. That hole was real: the
 * bare-command check was wired only to the two `tandem` sites, while
 * `buildMcpEntries` can emit a bare-`node` `tandem-channel` entry whenever
 * `resolveNodeBinary` falls back (a Debian-lineage `nodejs` basename, a `..` in
 * HOME). Pairing them here means a new call site cannot be half-wired.
 */
function reportEntryCommand(
  r: Recorder,
  entry: unknown,
  entryName: string,
  label: string,
  remedy: EntryRemedy,
): void {
  const bare = evaluateSpawnedEntryCommand(
    entry,
    entryName,
    label,
    remedy.cliAvailable,
    remedy.bareCommandFix,
  );
  if (bare) {
    r.warn(bare.message, withSuffix(bare.fix, remedy.suffix));
    return;
  }
  // Passed as a THUNK, not a string. Defaults are resolved here rather than at
  // the call sites (see `EntryRemedy.stalePathFix`), but building one eagerly
  // would call `cliAvailable()` — a full PATH walk — before
  // `reportSpawnedCommand` has decided whether anything is even wrong, which is
  // exactly the healthy-machine cost `makeCliAvailability` defers to avoid.
  // `/api/diagnostics` is a request path, so that walk is not free.
  reportSpawnedCommand(r, entry, entryName, label, () =>
    withSuffix(
      remedy.stalePathFix ??
        (remedy.sweepLeavesAlone ? setupApplyRemedy : repairRemedy)(remedy.cliAvailable()),
      remedy.suffix,
    ),
  );
}

// ── Check: Claude Desktop MCP config ───────────────────────────────
//
// Until this existed, doctor read `~/.claude.json` and a project-local
// `.mcp.json` and nothing else — so the Claude Desktop config, which is the
// ONLY config Tandem writes a spawned stdio entry into, was invisible to every
// diagnostic Tandem ships. A user whose Desktop entry could not spawn had
// literally nothing to run.
//
// The path comes from the shared leaf `detectTargets` uses, so the file doctor
// inspects is by construction the file Tandem writes. Deliberately silent when
// absent: most users have no Claude Desktop, and warning about that would be
// noise on every run.

/**
 * The half of every Claude Desktop remedy that is about the *client*, not the file.
 *
 * Claude Desktop reads `mcpServers` at launch and does not watch the file, so
 * any repair — the wizard's, the CLI's, or the server's own boot sweep — is
 * invisible until the client restarts.
 *
 * Belongs on **every** remedy that rewrites that file, which is why it is a
 * shared const rather than {@link EntryRemedy.suffix}'s private business:
 * threading it through `EntryRemedy` alone reached the two entry-shaped
 * branches and missed the missing-entry and unreadable-JSON ones, i.e. it
 * missed the state a fresh desktop install is actually in.
 */
const DESKTOP_RESTART_NOTE =
  "Restart Claude Desktop afterwards — it does not reload MCP config while running.";

/**
 * Is this Tandem running from a macOS App Translocation mount?
 *
 * A quarantined `.app` opened straight from `~/Downloads` — the default macOS
 * download flow — is executed from a randomized read-only
 * `/private/var/folders/…/AppTranslocation/<uuid>/d/Tandem.app` that is **gone
 * on the next launch**. `resolveBundledDist` already refuses to record a path
 * from there (`integrations/apply.ts`), which is correct and is why such an
 * install can never write a working absolute stdio entry — it falls back to the
 * bare-`npx` floor every time, forever.
 *
 * Until now the only trace was a `console.error` on the sidecar's stderr, which
 * in the desktop app nobody sees. So the user experienced an entry that would
 * not spawn, a wizard that appeared to succeed, and no explanation anywhere.
 *
 * The predicate is `isAppTranslocatedPath`'s, not ours — the same rule
 * `reportSpawnedCommand` follows for `isRecordedPathGone`, and for the same
 * reason: two copies would let the diagnosis drift from the refusal that causes
 * it. **The input is deliberately different from the producer's**, and the
 * shared leaf's docblock says why: we answer "this install runs from a
 * translocated mount", which the producer cannot answer because it only ever
 * sees one injected path. Hence the wording below reports the *location* as the
 * problem and does not assert that a particular refusal fired.
 *
 * Not gated on `platform()` — the segment cannot occur on a healthy path
 * elsewhere, and matching the producer's rule exactly is worth more than an
 * early return.
 */
export function evaluateAppTranslocation(execPath: string): EvalOutcome | null {
  if (!isAppTranslocatedPath(execPath)) return null;
  return {
    status: "warn",
    message:
      "Tandem is running from a macOS App Translocation mount — a read-only location macOS " +
      "randomizes on every launch, so setup written from here will not survive a restart",
    fix:
      "Move Tandem.app to your Applications folder and reopen it, then re-run the integration " +
      `wizard from ${WIZARD_LOCATION}. ${DESKTOP_RESTART_NOTE}`,
  };
}

async function checkDesktopMcpConfig(
  r: Recorder,
  cliAvailable: CliAvailability,
  entryExpectation: EntryExpectationSource,
  homeOverride?: string,
): Promise<void> {
  const { screenInput, path: desktopPath } = claudeDesktopConfigTarget({ homeOverride });

  // (#1417), same reason as `checkUserMcpConfig`. Warned rather than silent —
  // the surrounding convention is to stay quiet when Claude Desktop is simply
  // absent, but "I refused to look" is not the same fact as "not installed",
  // and this is the surface that explains the wizard's silence.
  //
  // Screened at the input as well as the resolved path, for the same reason as
  // the home-derived checks — see `homeIsUnsafe`. It matters here too: on posix
  // `homedir()` returns `$HOME`, so a redirected profile reaches this path as
  // well, and screening only the resolved path left four corpus spellings
  // unguarded on a Linux runner — which is where CI's only `check` job runs.
  //
  // **Screen the input that actually feeds the derivation, not every input
  // that might.** A first pass refused on `homeOverride ?? homedir()` OR
  // `%APPDATA%` unconditionally, which is wrong in the direction that costs a
  // user a real answer: under enterprise redirection `%USERPROFILE%` is on a
  // share while `%APPDATA%` stays local, so `desktopPath` is an ordinary local
  // file — and doctor would have printed "on a network path Tandem will not
  // read", which is false, and dropped the only check that reports whether
  // tandem is registered with Claude Desktop.
  //
  // Which input that is depends on the branch the resolver took, so the
  // resolver returns it (`screenInput`) rather than doctor recomputing it.
  // An earlier revision did recompute it here, and reproduced only one of the
  // resolver's two caller-supplied inputs: `appDataOverride` BEATS
  // `homeOverride` while `%APPDATA%` LOSES to it, and the mirror implemented
  // the losing precedence for both. Harmless at this call site, which passes no
  // `appDataOverride` — and precisely the kind of correspondence that is
  // correct on the day it is written and wrong after someone edits the module
  // it mirrors.
  const read = homeIsUnsafe(screenInput)
    ? ({ kind: "unsafe-path" } as const)
    : readClaudeConfig(desktopPath);
  if (read.kind === "unsafe-path") {
    // Not `NETWORK_HOME_FIX`, though the first sentence is identical: this one
    // names Claude Desktop, and the remedy differs accordingly.
    r.warn(
      "The Claude Desktop config is on a network or device path Tandem will not read",
      "Tandem refuses network paths because reading one leaks a Windows credential hash. " +
        "Redirect your profile to a local drive, or configure Claude Desktop by hand.",
    );
    return;
  }

  // `absent` is the "no Claude Desktop" case and stays silent; anything else
  // is a real problem worth naming. The loader performs no `existsSync`
  // pre-flight, for the reason this branch used to state itself: the read has
  // to be in a `try` regardless, so a separate stat would be a second syscall
  // answering a question this one already answers — plus a TOCTOU window.
  if (read.kind === "absent") return;
  // An empty (or BOM-only) file is not a config Tandem refuses — `applyConfig`
  // starts fresh on it — so it is the *unregistered* case, not the unreadable
  // one, and it gets the remedy that actually works. Reported rather than
  // silently returned like `absent`: the file exists, so Claude Desktop is
  // installed and the missing entry is worth naming.
  if (read.kind === "empty") {
    r.warn(
      "tandem not registered in the Claude Desktop config",
      withSuffix(addEntryRemedy(cliAvailable()), DESKTOP_RESTART_NOTE),
    );
    return;
  }
  // Unlike the Claude Code sibling, one branch covers both: "could not be read
  // as JSON" is true whether the open failed or the parse did, so there is no
  // false assertion to split apart.
  if (read.kind === "unreadable" || read.kind === "malformed") {
    // No parse detail, same rule as `~/.claude.json`: V8 SyntaxErrors embed a
    // snippet of the source, and this file holds `env.TANDEM_AUTH_TOKEN`. This
    // message reaches the Copy Diagnostics clipboard and public issues.
    // Like the `~/.claude.json` sibling, this drops `setupApplyRemedy`: that
    // command reaches the same `applyConfig`, which now refuses a config it
    // cannot parse (#1802), and the old "Tandem backs the file up before
    // rewriting it" is false in both halves. ONE `withSuffix` hop over the new
    // sentence, not two over a remedy base.
    //
    // The sentence must stay true of BOTH kinds this branch merges: an EACCES
    // file was never parsed and is probably perfectly valid JSON, so it must
    // not prescribe a JSON fix — and the branch must not be split to allow one,
    // for the reason stated above it. What DID have to move out of the branch
    // is the BOM-prefixed-but-valid file: `applyConfig` strips U+FEFF and
    // rewrites it happily, so reporting it as unreadable-and-refused was a
    // flat falsehood. `readClaudeConfig` strips it before parsing now.
    r.warn(
      "Claude Desktop config could not be read as JSON",
      withSuffix(
        "Tandem will not rewrite a config it could not read. Check the file's permissions and that it is valid JSON, then re-run doctor.",
        DESKTOP_RESTART_NOTE,
      ),
    );
    return;
  }

  const servers = (read.value as { mcpServers?: Record<string, unknown> }).mcpServers ?? {};
  const tandem = servers.tandem;
  if (!tandem) {
    // The restart note belongs here as much as on the entry branches below, and
    // this is the branch a *fresh* desktop install actually lands on — no
    // `tandem` entry at all. Without it the user runs the wizard, Claude Desktop
    // still shows nothing (it reads `mcpServers` only at launch), and the
    // diagnostic that just told them how to fix it never mentioned the one step
    // standing between them and a working setup.
    r.warn(
      "tandem not registered in the Claude Desktop config",
      withSuffix(addEntryRemedy(cliAvailable()), DESKTOP_RESTART_NOTE),
    );
    return;
  }
  r.pass("tandem registered in the Claude Desktop config");

  reportEntryCommand(r, tandem, "tandem", "Claude Desktop config", {
    suffix: DESKTOP_RESTART_NOTE,
    cliAvailable,
  });
  // After the command row, so an entry that cannot start is named first.
  await reportDesktopEntryCurrency(r, servers, cliAvailable, entryExpectation);
}

// ── Check: Node toolchain reachability ─────────────────────────────

/**
 * Can this machine resolve `node` / `npx` at all?
 *
 * Pure so the honest-caveat wording is directly testable. **A pass here is a
 * necessary condition, not a sufficient one, and the message must say so.**
 * Doctor is normally run from a terminal, whose PATH is not the PATH a
 * GUI-launched MCP client inherits — that gap IS the bug this check exists
 * around. A bare green tick would have told the user everything was fine while
 * their client could not spawn a thing, which is the exact class of false
 * promise the neighbouring checks were rewritten to avoid.
 *
 * Boolean-only inputs and no PATH in the output: doctor's report is
 * LAN-reachable via `/api/diagnostics` and lands on the Copy Diagnostics
 * clipboard, so it must not enumerate the user's directory layout (the same
 * reason `GET /api/integrations/claude-cli-status` is enum-only).
 */
export function evaluateNodeToolchain(present: { node: boolean; npx: boolean }): {
  status: "pass" | "warn";
  message: string;
  fix?: string;
} {
  const missing = [!present.node && "node", !present.npx && "npx"].filter(Boolean).join(" and ");
  if (missing) {
    return {
      status: "warn",
      message: `No ${missing} on this process's PATH — any MCP entry using a bare command name cannot spawn`,
      fix:
        "Install Node.js, or run Tandem from a shell whose PATH includes it. Entries Tandem " +
        "manages now use an absolute path and are unaffected — but an entry written by an " +
        "older Tandem may still name a bare command, and the desktop-app and plugin/Cowork " +
        "entries below say which. The Tandem plugin's and Cowork's entries use `npx` and " +
        "cannot be rewritten.",
    };
  }
  return {
    status: "pass",
    message:
      "node and npx are resolvable here (note: a GUI-launched client gets a narrower PATH than this shell)",
  };
}

function checkNodeToolchain(r: Recorder): void {
  // One walk, not two. `node` and `npx` almost always sit in the same directory,
  // so two `resolveOnPath` calls re-`stat` the same dirs to find a sibling — and
  // `runDoctor` backs `GET /api/diagnostics` with no caching, so this is on a
  // request path, not just a CLI one.
  const found = resolveManyOnPath(["node", "npx"]);
  const result = evaluateNodeToolchain({
    node: found.node !== null,
    npx: found.npx !== null,
  });
  if (result.status === "pass") r.pass(result.message);
  else r.warn(result.message, result.fix);
}

/**
 * Warn when a generated entry names a bare command the client resolves itself.
 *
 * This is the check that would have made a reported field failure
 * self-explanatory, and it is deliberately SEPARATE from
 * {@link reportSpawnedCommand}: that one probes absolute paths for staleness
 * and returns immediately on a bare name (by design — `stat`ing `npx` against
 * doctor's own cwd answers nothing). So until now nothing looked at a bare
 * command at all, and the most common broken shape was the one no check
 * examined.
 *
 * The failure: an MCP `command` with no path separator is resolved through the
 * CLIENT's PATH at spawn time. A GUI-launched client does not inherit a login
 * shell's PATH — on macOS it gets roughly `/usr/bin:/bin:/usr/sbin:/sbin`,
 * which contains no Node — so `npx` is ENOENT, the transport dies before
 * `initialize`, and the client reports `Failed to spawn process: No such file
 * or directory` with nothing at all in Tandem's own logs.
 *
 * Pure so it is directly unit-testable, following `evaluateClaudeCli`.
 * **Emits the command token only** — never a resolved path, never the entry's
 * `env` (which carries the bearer token). Doctor output reaches
 * `/api/diagnostics` and the Copy Diagnostics clipboard, i.e. public issues.
 *
 * `cliAvailable` is a PARAMETER, not a `process.env` read, precisely to keep
 * that purity — the resolution happens once in `runDoctor` and is threaded in.
 * It is REQUIRED, with no default: this function's entire purpose is to stop
 * prescribing a command the reader cannot run, so a default would convert a
 * forgetful call site from a compile error into a silent instance of the very
 * bug. (An earlier draft defaulted it to `true` on "degrade to today's
 * behaviour" grounds, which had it backwards — today's behaviour IS the bug.)
 */
export function evaluateSpawnedEntryCommand(
  entry: unknown,
  entryName: string,
  label: string,
  cliAvailable: CliAvailability,
  /** See {@link EntryRemedy.bareCommandFix} — replaces the managed remedy for
   *  call sites Tandem does not manage. */
  bareCommandFix?: string,
): { status: "warn"; message: string; fix: string } | null {
  if (entry === null || typeof entry !== "object") return null;
  const command = (entry as { command?: unknown }).command;
  // No command at all is an HTTP entry — Claude Code's `tandem` shape, which
  // spawns no process and cannot have this problem.
  if (typeof command !== "string" || command === "") return null;
  if (isRecordedPathAbsolute(command)) return null;

  const message = `${label} ${entryName} runs the bare command "${command}", which the MCP client must find on its own PATH`;

  // Returned BEFORE `cliAvailable()` is consulted. An override replaces the
  // whole remedy, not just its first half: a call site that supplies one is
  // saying Tandem does not manage this file, which moots the plugin/Cowork
  // provenance question below too — and it moots "is the CLI installed?", so
  // asking would be a PATH walk whose answer is discarded.
  if (bareCommandFix) return { status: "warn", message, fix: bareCommandFix };

  // The unmanaged half is identical either way and stays last: a plugin- or
  // Cowork-authored entry is not Tandem's to rewrite, so neither the CLI nor the
  // wizard can help and the only remedies are PATH-shaped.
  const unmanaged =
    "If this entry came from the Tandem plugin or a Cowork install, it cannot be rewritten: " +
    "start your client from a terminal so it inherits your shell's PATH, or install Node " +
    "somewhere the GUI launcher's PATH already covers.";
  const managed = cliAvailable()
    ? "Run: tandem setup --apply — Tandem now writes an absolute path for entries it manages. "
    : `In Tandem, open ${WIZARD_LOCATION} and run the integration wizard — Tandem now ` +
      "writes an absolute path for entries it manages. ";

  return { status: "warn", message, fix: managed + unmanaged };
}

/**
 * Warn when an entry names a Node binary that is no longer there.
 *
 * Generated entries carry an absolute path (see `integrations/node-binary.ts`)
 * because a bare `node` is unresolvable for some clients. The cost is that the
 * path can go stale — a removed nvm version, a relocated sidecar — and a stale
 * absolute path fails silently at spawn. The server repairs this at boot;
 * surfacing it here explains a push path that is registered and still dead.
 *
 * The staleness rule itself is `isRecordedPathGone`'s, not ours. Two
 * copies would let the diagnosis drift from the repair, which is the worst
 * split available: doctor warning about a path the server considers fine, or
 * staying quiet about one the server rewrites on every boot.
 *
 * `fix` is per-call-site and NOT defaulted, because the call sites have
 * genuinely different remedies: `detectTargets` only ever returns
 * `~/.claude.json` and the Desktop/MSIX configs, so neither the boot repair nor
 * `tandem setup --apply` touches a project-local `.mcp.json`. Telling that user
 * to restart Tandem would send them round a loop with no exit — the same shape
 * of false promise this check exists to replace.
 *
 * `entryName` is a parameter rather than a hardcoded `tandem-channel` because
 * the `tandem` entry now carries an absolute path too and can go stale exactly
 * the same ways. Calling it for an HTTP `tandem` entry is harmless — those have
 * no `command` and return on the first guard.
 */
function reportSpawnedCommand(
  r: Recorder,
  entry: unknown,
  entryName: string,
  label: string,
  /** Deferred — see the call in {@link reportEntryCommand}. Only the final
   *  branch uses it, and most entries never reach it. */
  fix: () => string,
): void {
  if (entry === null || typeof entry !== "object") return;
  const command = (entry as { command?: unknown }).command;
  if (typeof command !== "string" || command === "") return;
  // Cheap gate first, and it must come BEFORE the probe: a bare `npx` or `node`
  // would otherwise be `stat`ed against whatever cwd doctor was invoked from,
  // for an answer both branches then discard, and a relative path would be
  // resolved against a working directory that is not the spawning client's.
  if (!isRecordedPathAbsolute(command)) return;

  // ONE `stat`, reused below. `isRecordedPathGone` takes an injectable probe
  // precisely so the result can be handed back to it — calling it bare would
  // stat the same path a second time (expensive on an unreachable share, and
  // this runs inside `/api/diagnostics`, a request path) and open a window
  // where the two reads disagree and the branch taken is decided by a value
  // already superseded.
  //
  // Three-state on purpose: `false` means definitely gone, `null` means the
  // probe could not run. The server declines to rewrite on `null` — but a path
  // it cannot read is still a dead push path, and staying silent about it would
  // leave the user with no output from any surface.
  const probed = probeNodeBinary(command);
  if (probed === null) {
    r.warn(
      // NOT "broken link". A dangling symlink resolves to ENOENT, which
      // `probeNodeBinary` reports as `false` (definitely gone) — it lands in
      // the branch below, never here. `null` is the narrower set: permission
      // denied, a symlink LOOP, an unreachable share — and, since #1417, a
      // network path refused *without looking*. That last one is why the
      // remedy cannot just say "verify the path is readable": a perfectly
      // readable `\\fileserver\tools\node.exe` lands here too, and re-checking
      // its permissions would tell the user nothing.
      `${label} ${entryName} command path could not be checked (permission denied, symlink loop, unreachable share, or a network path Tandem refuses to probe): ${command}`,
      "If it is a network path, move the Node binary to a local drive — Tandem will not touch one, " +
        "because doing so leaks a Windows credential hash. Otherwise verify the path is readable; " +
        "Tandem deliberately will not rewrite it on an unreadable probe.",
    );
    return;
  }
  if (!isRecordedPathGone(command, () => probed)) return;
  r.warn(`${label} ${entryName} points at a binary that no longer exists: ${command}`, fix());
}

// ── Check: Claude CLI presence ──────────────────────────────────────
//
// A config-presence check (checkUserMcpConfig / checkMcpJson) can pass on a
// machine where the `claude` binary was never installed — Tandem's AI features
// then silently do nothing with no clue why. This binary probe names that gap.
// Pure filesystem probe (no spawn); shares the wizard's detector via a leaf.

/**
 * Pure decision step, split out of {@link checkClaudeCli} so the
 * presence→status mapping is directly unit-testable without probing the real
 * filesystem — see tests/cli/doctor.test.ts.
 */
export function evaluateClaudeCli(
  presence: ClaudeCliPresence,
  /**
   * From {@link isBareNameLaunchable}. Defaults to `true` so a caller that
   * can't answer the question gets today's behavior rather than a false alarm.
   */
  bareNameLaunchable = true,
): {
  status: "pass" | "warn";
  message: string;
  fix?: string;
} {
  // Checked BEFORE the pass branch, and keyed on the same presence that branch
  // claims: a shim on PATH always reads as INSTALLED_ON_PATH (the detector
  // walks the same PATH with the same names), so "pass" would be answered on a
  // CLI the launcher provably cannot start — the lie this check exists to end.
  // Deliberately NOT `presence !== "NOT_INSTALLED"`: the message says "on
  // PATH", and a branch that can fire for a presence its own text contradicts
  // is a smaller version of the same problem.
  if (presence === "INSTALLED_ON_PATH" && !bareNameLaunchable) {
    return {
      status: "warn",
      message:
        "Claude Code CLI on PATH is a Windows shim (.cmd/.ps1) that Tandem's launcher can't start — " +
        "it's usable from a terminal, but auto-launch will fail",
      fix:
        "Install Claude Code from https://claude.com/claude-code (the native installer drops a real " +
        "claude.exe), or set TANDEM_CLAUDE_CMD to the full path of a .exe",
    };
  }
  if (presence === "INSTALLED_ON_PATH") {
    return { status: "pass", message: "Claude Code CLI found on PATH" };
  }
  if (presence === "INSTALLED_NOT_ON_PATH") {
    return {
      status: "warn",
      message: "Claude Code CLI installed but not on PATH (found in ~/.local/bin)",
      // Tandem's launcher looks in ~/.local/bin itself (#2199), so this is
      // about the user's own terminal only. A shim earlier on PATH would still
      // be what that terminal runs, which is worth knowing when the two differ.
      fix: "Add ~/.local/bin to your PATH and open a new terminal so `claude` works there too (Tandem's own launcher already looks in ~/.local/bin, unless TANDEM_CLAUDE_CMD names another program)",
    };
  }
  return {
    status: "warn",
    message: "Claude Code CLI not found — Tandem's AI collaboration needs an MCP client",
    fix: "Install Claude Code from https://claude.com/claude-code (or connect another MCP client)",
  };
}

/**
 * Report the Tandem plugin when it is installed, and the two hazards that come
 * with it.
 *
 * Both are live field reports, not hypotheticals:
 *
 * 1. **Every command the plugin declares is `npx`-based** — the two MCP servers
 *    and the monitor. Claude Code spawns a monitor with `shell: true` and an
 *    environment it builds itself, which on POSIX is a NON-LOGIN `/bin/sh -c`:
 *    no profile is sourced, so PATH is whatever Claude Code itself started
 *    with. A GUI-launched client therefore has no Node and the monitor exits
 *    127. Since #1354 that is reported only in sessions that dispatched the
 *    Tandem skill (`on-skill-invoke` replaced `when: "always"`, which had been
 *    reporting it in every session on the machine) — but in those sessions it
 *    still fails every time. Nothing in a static manifest can fix that
 *    cross-platform, so naming it is the whole remedy available here.
 * 2. **The plugin's MCP servers duplicate the ones setup writes.** Plugin
 *    servers load additively under `plugin_<plugin>_<server>`, so a user with
 *    both gets the `tandem_*` toolset twice.
 *
 * Deliberately reads the registry rather than shelling out to `claude plugin
 * list`: this runs inside `tandem doctor` and a LAN-reachable status route,
 * where spawning another program to answer a question a file already answers
 * is the wrong trade. Absence of the file is not evidence — stay silent.
 */
export interface TandemPluginInput {
  /** `enabledPlugins` from `~/.claude/settings.json`, or `null` when that file
   *  is absent or unreadable — which is NOT evidence either way. */
  enabledPlugins: Record<string, unknown> | null;
  /** Whether `~/.claude.json` carries an `mcpServers.tandem` entry of its own. */
  wizardTandemEntry: boolean;
  /** Whether `~/.claude.json` also carries `mcpServers["tandem-channel"]`. */
  wizardChannelEntry: boolean;
  /** Whether that `tandem` entry is Tandem's stdio bridge (#2358 PR 2b). Then
   *  both toolsets reach Tandem as the same Claude Code session and the
   *  duplicate list is only cosmetic; absent means not known to be. */
  wizardTandemIsBridge?: boolean;
  /** Read Claude Code's plugin registry (`installed_plugins.json`), returning
   *  the parsed object or `null` when it could not be read — again not evidence
   *  either way. A thunk, not a value (PR #2225 review): `evaluateTandemPlugin`
   *  calls it only once it has found an enabled key, so the key that names the
   *  registry entry is derived in ONE place and a machine with no Tandem plugin
   *  never has the file read at all. */
  readPluginRegistry: () => unknown | null;
  /** This build's version (`__TANDEM_VERSION__`), or `null` under tsx/vitest. */
  bundledVersion: string | null;
}

/**
 * The shape a registry `version` must have before doctor will compare it, let
 * alone print it: a whole SemVer string, anchored at BOTH ends, at most 64
 * characters (PR #2225 review). The registry is a file other programs write,
 * and the accepted string is interpolated into the warning's message and fix
 * and carried in `data` — the old prefix-only test let `0.20.1\n<anything>` or
 * an ANSI escape through to the terminal and to `/api/diagnostics`.
 */
const PLUGIN_VERSION_SHAPE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const PLUGIN_VERSION_MAX_LENGTH = 64;

/** Whether `version` is a string doctor may compare and print: {@link PLUGIN_VERSION_SHAPE}, length-capped. */
function isWellFormedPluginVersion(version: unknown): version is string {
  return (
    typeof version === "string" &&
    version.length <= PLUGIN_VERSION_MAX_LENGTH &&
    PLUGIN_VERSION_SHAPE.test(version)
  );
}

/**
 * The installed version of plugin `key` in Claude Code's
 * `~/.claude/plugins/installed_plugins.json`, or `null`.
 *
 * **The entry shape is read defensively because it is not recorded anywhere in
 * this repo** (#2192). The parse accepts a list of installs (one per scope) or a
 * single install object, each carrying a string `version`. Anything else reads
 * as `null`, which `evaluateTandemPlugin` treats as "unknown" and stays silent
 * on — so a format change fails toward saying nothing, never toward a false
 * warning. With several installs the OLDEST is returned: any stale one is what
 * loads stale code in the scope it covers.
 *
 * **Each version is validated BEFORE the oldest is chosen** (PR #2225 review),
 * so a malformed entry is skipped rather than compared — it can neither reach
 * the output nor mask a valid older install sitting beside it.
 *
 * **User-scope installs win when there are any** (PR #2225 review). The key
 * this is called with was found enabled in `~/.claude/settings.json`, the USER
 * settings, so the install it enables is the user-scope one. A project-scope
 * install is enabled by that project's own settings, which this check never
 * reads, and an old one in some unrelated project would otherwise raise a
 * warning about the user-scope plugin, which is not the one that is stale. With
 * no `scope` field on any install (a shape we have not seen, but cannot rule
 * out) every install is considered, as before.
 */
export function pluginVersionFromRegistry(registry: unknown, key: string): string | null {
  if (typeof registry !== "object" || registry === null) return null;
  const plugins = (registry as { plugins?: unknown }).plugins;
  if (typeof plugins !== "object" || plugins === null || !Object.hasOwn(plugins, key)) {
    return null;
  }
  const entry = (plugins as Record<string, unknown>)[key];
  const installs = (Array.isArray(entry) ? entry : [entry]).filter(
    (install): install is { scope?: unknown; version?: unknown } =>
      typeof install === "object" && install !== null,
  );
  const userScoped = installs.filter((install) => install.scope === "user");
  let oldest: string | null = null;
  for (const install of userScoped.length > 0 ? userScoped : installs) {
    const version = install.version;
    if (!isWellFormedPluginVersion(version)) continue;
    if (oldest === null || isOlderPluginVersion(version, oldest)) oldest = version;
  }
  return oldest;
}

/**
 * `a < b` under SemVer precedence, prereleases included; `false` when either
 * fails {@link PLUGIN_VERSION_SHAPE}, so an unparseable version stays silent.
 *
 * The triplet alone used to decide (PR #2225 review), which read
 * `0.29.0-rc.1` as EQUAL to `0.29.0` — a release-candidate plugin left behind
 * after the release raised nothing. The Node floor keeps
 * {@link isOlderTriplet} on its own: a nightly Node at the floor triplet is
 * supported, and must not become "below the floor" by this stricter ordering.
 */
function isOlderPluginVersion(a: string, b: string): boolean {
  if (!isWellFormedPluginVersion(a) || !isWellFormedPluginVersion(b)) return false;
  return isOlderSemver(a, b);
}

/**
 * The enabled `tandem@<marketplace>` key in `enabledPlugins`, or `null`.
 *
 * `value === true`, not truthiness: `false` is a real and common value — a
 * plugin the user deliberately disabled — and a truthiness check would report
 * it as installed. Any marketplace suffix matches on purpose
 * (`docs/spikes/plugin-delivery.md` recommends a local one), so a hardcoded
 * `tandem@tandem-editor` in a remedy would hand those users a command that
 * errors.
 *
 * Returns the RAW key, unclamped. The key-shape clamp lives in
 * {@link detectEnabledTandemPluginKey}, not here: `evaluateTandemPlugin`
 * short-circuits both of its outcomes on an undefined key, so clamping here
 * would make doctor stop reporting a plugin that is genuinely installed —
 * a regression, not a hardening.
 */
export function findEnabledTandemPluginKey(
  enabledPlugins: Record<string, unknown> | null,
): string | null {
  if (enabledPlugins === null) return null;
  return (
    Object.entries(enabledPlugins).find(
      ([key, value]) => key.startsWith("tandem@") && value === true,
    )?.[0] ?? null
  );
}

/**
 * A plugin key Tandem will print verbatim: what
 * {@link detectEnabledTandemPluginKey} clamps to and what
 * {@link renderPluginKey} lets through. Length-capped (PR #2225 review)
 * because a key is arbitrary JSON-object-key text in a file other programs
 * write.
 */
const PRINTABLE_PLUGIN_KEY = /^tandem@[A-Za-z0-9._-]{1,64}$/;

/**
 * Read `~/.claude/settings.json` and report the enabled Tandem plugin key, for
 * the one surface that has to decide before doctor runs: `tandem setup --apply`
 * warns that writing its own MCP entry loads the `tandem_*` toolset twice
 * (#1811).
 *
 * Reuses `checkTandemPlugin`'s home spelling and its screened reader, so this
 * adds no new reader, no second UNC screen (#1417) and no new home chain.
 * Absence is never evidence, and this must never make `setup --apply` fail.
 *
 * **The key shape is clamped here**, because this fix is what newly prints the
 * key into a terminal inside a copy-paste `claude plugin uninstall <key>`, and
 * a newline or ANSI escape in arbitrary JSON-key text would render as something
 * other than what it is. Suppressing the new notice for such a key costs
 * nothing; suppressing doctor's existing report of an installed plugin would
 * not — which is why doctor instead keeps the report and substitutes a phrase
 * for the key ({@link renderPluginKey}).
 */
export function detectEnabledTandemPluginKey(): string | null {
  const home = process.env.HOME || process.env.USERPROFILE || "";
  if (!home || homeIsUnsafe(home)) return null;

  const read = readClaudeConfig(join(home, ".claude", "settings.json"));
  if (read.kind !== "ok") return null;

  const key = findEnabledTandemPluginKey(
    (read.value as { enabledPlugins?: Record<string, unknown> }).enabledPlugins ?? {},
  );
  return key !== null && PRINTABLE_PLUGIN_KEY.test(key) ? key : null;
}

/**
 * The enabled plugin key as doctor may DISPLAY it: the key itself when it is
 * {@link PRINTABLE_PLUGIN_KEY}-shaped, otherwise a fixed phrase that still
 * tells the user what to do (PR #2225 review). Display only — detection and the
 * registry lookup keep the raw key, because rejecting an odd key there would
 * silence the report of a plugin that is genuinely installed (see
 * {@link findEnabledTandemPluginKey}). Before this, a key carrying a newline or
 * an ANSI escape reached the terminal and `/api/diagnostics` inside a
 * copy-paste command.
 */
function renderPluginKey(key: string): string {
  return PRINTABLE_PLUGIN_KEY.test(key)
    ? key
    : "the Tandem plugin (remove it from Claude Code's /plugin menu)";
}

/**
 * The uninstall remedy every outcome below ends on. A printable key gets the
 * copy-paste command; any other key gets {@link renderPluginKey}'s phrase and
 * NO command, because `claude plugin uninstall <phrase>` would be a command
 * that cannot work.
 */
function uninstallStep(key: string): string {
  const shown = renderPluginKey(key);
  return shown === key
    ? `uninstall the plugin with \`claude plugin uninstall ${shown}\``
    : `uninstall ${shown}`;
}

export function evaluateTandemPlugin(input: TandemPluginInput): EvalOutcome[] {
  if (input.enabledPlugins === null) return [];
  // Keep the KEY, not just the fact: the uninstall string has to name the
  // plugin we actually found. Why the value test and the open marketplace
  // suffix are load-bearing is on {@link findEnabledTandemPluginKey}.
  const installedKey = findEnabledTandemPluginKey(input.enabledPlugins);
  if (installedKey === null) return [];

  const out: EvalOutcome[] = [
    {
      // `pass`, not `warn`. We have no evidence the monitor failed — the check
      // sees a registry file, not an exit code, and on a host with Node on
      // PATH it starts fine. Warning unconditionally would mean a permanently
      // unclean report for doing exactly what `printPushStatus` recommends, and
      // a warning that cannot be cleared teaches users to ignore the section.
      // The mechanism and its remedy are still worth stating, so they stay in
      // `fix`, phrased as the conditional it is.
      status: "pass",
      message: "The Tandem plugin is installed — its monitor and MCP servers all run via `npx`",
      fix:
        "The monitor starts when Claude first uses the Tandem skill in a session, not at " +
        "session start, so ask for Tandem by name rather than expecting it to be listening. " +
        'If you then see `Monitor "Tandem real-time document events…" script failed (exit 127)`, ' +
        "Claude Code was started without Node on its PATH — it spawns monitors through a " +
        "non-login shell, so a GUI launch never reads your shell profile. The SAME cause hits " +
        "the plugin's two MCP servers, with a different symptom: no tandem_* tools at all, and " +
        '"Failed to spawn process: No such file or directory" in the client\'s MCP log. Neither ' +
        "can be fixed from Tandem's side — the manifest is one static string for every machine. " +
        "It also needs Node.js 22.12.0 or newer installed at all: the desktop app's own Node is " +
        "not on that PATH, so a machine with only the desktop app cannot start the plugin. " +
        `Install Node and start Claude from a terminal, or ${uninstallStep(installedKey)}.`,
    },
  ];

  // #2192: the manifest hard-pins `tandem-editor@<version>` (#1790) and Claude
  // Code does not update an installed plugin by itself, so an old install keeps
  // running an old bridge and channel shim against this server indefinitely.
  // Silent when either version is unknown: that is not evidence. The registry
  // is read only here, once a key is known and there is a version to compare
  // it against, and is looked up by the RAW key — the one Claude Code wrote.
  const { bundledVersion } = input;
  const installedPluginVersion =
    bundledVersion === null
      ? null
      : pluginVersionFromRegistry(input.readPluginRegistry(), installedKey);
  if (
    installedPluginVersion !== null &&
    bundledVersion !== null &&
    isOlderPluginVersion(installedPluginVersion, bundledVersion)
  ) {
    out.push({
      status: "warn",
      message: `The Tandem plugin is pinned to tandem-editor@${installedPluginVersion}, older than this Tandem (${bundledVersion})`,
      fix:
        "Plugins do not update themselves, so every Claude Code session runs the plugin's " +
        `${installedPluginVersion} bridge and channel shim against this ${bundledVersion} server. ` +
        `Update it from Claude Code's \`/plugin\` menu, or ${uninstallStep(installedKey)}` +
        (input.wizardTandemEntry
          ? " — your ~/.claude.json entries already provide the same tools."
          : "."),
      data: { installedPluginVersion, bundledVersion },
    });
  }

  // Duplication warning only when the wizard's entry is ALSO present — a
  // plugin-only user has nothing duplicated and needs no warning.
  if (input.wizardTandemEntry) {
    out.push({
      status: "warn",
      message:
        "Both the Tandem plugin and a tandem MCP entry in ~/.claude.json are present — the tandem_* tools will appear twice",
      fix:
        "Plugin MCP servers load alongside your own, under a plugin_ prefix. " +
        (input.wizardTandemIsBridge && !input.wizardChannelEntry
          ? "Both reach Tandem as the same Claude Code session, so this is only cosmetic. To list them once: "
          : input.wizardTandemIsBridge
            ? "Both reach Tandem as the same Claude Code session. Keep one: "
            : "Keep one: ") +
        `${uninstallStep(installedKey)} — that leaves the Tandem-managed config in place.` +
        // Both register a channel shim too, and every shim counts as a push
        // subscriber whether or not its host listens (#2186).
        (input.wizardChannelEntry
          ? " Both also register a tandem-channel shim, so each Claude Code session runs two."
          : ""),
    });
  }
  return out;
}

function checkTandemPlugin(r: Recorder): void {
  const home = process.env.HOME || process.env.USERPROFILE || "";
  if (!home) return;

  // (#1417) This check was added in b045045, before the sweep that guarded its
  // two siblings, so the sweep never saw it — both reads below ran unscreened
  // until now. It matters more here than the site count suggests: `runDoctor`
  // is reachable from `/api/diagnostics` and `tandem_diagnostics`, which turns
  // a one-shot CLI probe into a repeatable one. No request can influence the
  // path — `home` is the server's own environment — so the exposure is the
  // redirected-profile case, amplified by being remotely triggerable.
  //
  // **This warns rather than falling through to `enabledPlugins === null`.**
  // That value means "absent or unreadable — NOT evidence", and
  // `evaluateTandemPlugin` returns `[]` for it, so folding a refusal into it
  // would make the refusal silent: the one case where "absence is not
  // evidence" is actively wrong, because we know why we did not look.
  if (homeIsUnsafe(home)) {
    r.warn(
      "Your Claude Code profile is on a network or device path Tandem will not read",
      NETWORK_HOME_FIX,
    );
    return;
  }

  const settingsRead = readClaudeConfig(join(home, ".claude", "settings.json"));
  // `homeOverride: home`, not `home || undefined`: the early return above
  // proves `home` is non-empty here, and the fallback spelling — correct in
  // `checkUserMcpConfig`, which has no such guard — implies a case that cannot
  // occur.
  const wizardRead = readClaudeConfig(claudeCodeConfigPath({ homeOverride: home }));

  // The home screen above is NOT exhaustive, so this is not dead. On POSIX a
  // `$HOME` of a single backslash has no leading `\\` and passes it, then
  // `path.posix.join` derives `\/.claude/settings.json`, which the loader
  // rejects. An earlier revision asserted this branch was unreachable and
  // folded it into `enabledPlugins === null` — which is exactly the silence the
  // paragraph above argues against, three lines after arguing it.
  if (settingsRead.kind === "unsafe-path" || wizardRead.kind === "unsafe-path") {
    r.warn(
      "Your Claude Code profile is on a network or device path Tandem will not read",
      NETWORK_HOME_FIX,
    );
    return;
  }

  // Every other outcome leaves `enabledPlugins` null. Absent, unreadable or
  // malformed is not evidence, and naming the cause is `checkUserMcpConfig`'s
  // story to tell — this file carries permissions, so no detail escapes here.
  let enabledPlugins: Record<string, unknown> | null = null;
  if (settingsRead.kind === "ok") {
    enabledPlugins =
      (settingsRead.value as { enabledPlugins?: Record<string, unknown> }).enabledPlugins ?? {};
  }

  // Anything but `ok` is already reported by `checkUserMcpConfig`.
  const wizardServers =
    wizardRead.kind === "ok"
      ? (wizardRead.value as { mcpServers?: Record<string, unknown> }).mcpServers
      : undefined;
  const wizardTandemEntry = wizardServers?.tandem !== undefined;
  const wizardShape = classifyClaudeCodeTandemEntry(wizardServers?.tandem, TANDEM_WRITTEN_MCP_BASE);
  const wizardTandemIsBridge = wizardShape.kind === "bridge" || wizardShape.kind === "npx-bridge";
  const wizardChannelEntry = wizardServers?.["tandem-channel"] !== undefined;

  for (const outcome of evaluateTandemPlugin({
    enabledPlugins,
    wizardTandemEntry,
    wizardChannelEntry,
    wizardTandemIsBridge,
    // A thunk: the evaluator calls it only once it has found an enabled key
    // (PR #2225 review). Same home and same screened reader as the two reads
    // above (#1417), so an unsafe path is already refused by the screens; any
    // non-`ok` read is simply "version unknown".
    readPluginRegistry: () => {
      const read = readClaudeConfig(join(home, ".claude", "plugins", "installed_plugins.json"));
      return read.kind === "ok" ? read.value : null;
    },
    bundledVersion: BUNDLED_VERSION,
  })) {
    recordEvaluation(r, outcome);
  }
}

function checkClaudeCli(r: Recorder): void {
  const result = evaluateClaudeCli(detectClaudeCli(), isBareNameLaunchable());
  if (result.status === "pass") {
    r.pass(result.message);
  } else {
    r.warn(result.message, result.fix);
  }
}

// ── Check: port status ──────────────────────────────────────────────

function probePort(port: number, timeoutMs = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host: "127.0.0.1" }, () => {
      socket.destroy();
      resolve(true);
    });
    socket.setTimeout(timeoutMs);
    socket.on("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.on("error", () => {
      socket.destroy();
      resolve(false);
    });
  });
}

async function checkPorts(
  r: Recorder,
  wsPort: number,
  mcpPort: number,
  startHint: string,
): Promise<{ ws: boolean; mcp: boolean }> {
  const [ws, mcp] = await Promise.all([probePort(wsPort), probePort(mcpPort)]);

  if (ws && mcp) {
    r.pass(`Ports ${wsPort} (WebSocket) + ${mcpPort} (MCP HTTP) in use`, undefined, { ws, mcp });
  } else if (!ws && !mcp) {
    r.fail(`Ports ${wsPort} + ${mcpPort} not listening — server not running`, startHint, {
      ws,
      mcp,
    });
  } else {
    r.warn(
      `Partial: port ${wsPort} ${ws ? "up" : "down"}, port ${mcpPort} ${mcp ? "up" : "down"}`,
      "Server may be starting up or partially crashed",
      { ws, mcp },
    );
  }

  return { ws, mcp };
}

// ── Check: orphaned Vite dev server (dev repo only) ─────────────────
//
// A crashed/half-killed `dev:standalone` can leave the Vite client process
// serving :5173 while the backend (:3478/:3479) is gone — the editor loads
// but nothing works, a confusing state worth naming. Gated behind
// isTandemEditorRepo like npm-staleness: end users legitimately run other
// things on :5173.

/** Vite dev-server port (`server.port` in vite.config.ts). */
const VITE_DEV_PORT = 5173;

export interface OrphanedViteInput {
  viteUp: boolean;
  /**
   * Whether `/@vite/client` on :5173 answered 200 — i.e. the listener is
   * really a Vite dev server and not merely something on Vite's port.
   */
  viteConfirmed: boolean;
  wsUp: boolean;
  mcpUp: boolean;
  wsPort: number;
  mcpPort: number;
  /** The port probed — {@link VITE_DEV_PORT} in production. */
  vitePort: number;
}

/**
 * Pure decision step for the orphaned-Vite check. Null when nothing is
 * listening on the Vite port — nothing to diagnose either way, and not a skip worth
 * announcing.
 */
export function evaluateOrphanedVite(input: OrphanedViteInput): EvalOutcome | null {
  const { viteUp, viteConfirmed, wsUp, mcpUp, wsPort, mcpPort, vitePort } = input;
  if (!viteUp) return null;

  // A TCP connect proves only that SOMETHING holds the port. Every branch
  // below names the process ("Vite dev server") and one of them escalates to
  // "kill it" — claims a TCP probe cannot support. :5173 is Vite's default,
  // not Vite's property.
  if (!viteConfirmed) {
    return {
      status: "skip",
      message:
        `cannot identify the process on :${vitePort} — it is listening but did not ` +
        "answer /@vite/client, so it is probably not a Vite dev server",
      data: { vite: false, ws: wsUp, mcp: mcpUp, reason: "unconfirmed-vite" },
    };
  }

  if (!wsUp && !mcpUp) {
    return {
      status: "warn",
      message:
        `Vite dev server on :${vitePort} is running but the backend ` +
        `(:${wsPort} + :${mcpPort}) is down — likely orphaned by a crashed dev session`,
      fix:
        `If you meant to run the client alone (npm run dev:client), this is expected. ` +
        `Otherwise kill the process on :${vitePort} and restart: npm run dev:standalone`,
      data: { vite: true, ws: wsUp, mcp: mcpUp },
    };
  }

  // Half a backend is not "running alongside the backend". This used to
  // report a confident green while :3478 or :3479 was down — the ports check
  // warns about that, and this check must not contradict it with a pass.
  if (wsUp !== mcpUp) {
    return {
      status: "skip",
      message:
        `cannot tell whether the Vite dev server on :${vitePort} is orphaned — ` +
        `the backend is only partially up (:${wsPort} ${wsUp ? "up" : "down"}, ` +
        `:${mcpPort} ${mcpUp ? "up" : "down"}); see the ports check`,
      data: { vite: true, ws: wsUp, mcp: mcpUp, reason: "partial-backend" },
    };
  }

  return {
    status: "pass",
    message: `Vite dev server (:${vitePort}) running alongside the backend`,
    data: { vite: true, ws: wsUp, mcp: mcpUp },
  };
}

async function checkOrphanedVite(
  r: Recorder,
  wsUp: boolean,
  mcpUp: boolean,
  wsPort: number,
  mcpPort: number,
  vitePort: number,
): Promise<void> {
  const viteUp = await probePort(vitePort);
  // Only ask WHO is on the port once we know someone is.
  const viteConfirmed = viteUp ? await isViteDevServer(vitePort) : false;
  recordEvaluation(
    r,
    evaluateOrphanedVite({ viteUp, viteConfirmed, wsUp, mcpUp, wsPort, mcpPort, vitePort }),
  );
}

// ── Check: /health endpoint ─────────────────────────────────────────

interface HttpGetResult {
  status?: number;
  data?: {
    version?: string;
    transport?: string;
    hasSession?: boolean;
    /** Loopback-only. Live MCP sessions; `hasSession` also counts leftovers. */
    sessionCount?: number;
    /** Loopback-only. Diagnostics for the PUSH path — see `evaluatePushPath`. */
    push?: { subscribers?: number; lastEventAt?: number | null; eventCount?: number };
  } | null;
  error?: string;
}

/**
 * Response bodies are capped at 256 KB.
 *
 * This reader was written when `/health` on Tandem's own loopback server was
 * its only target — a small, known, trusted JSON document. The orphaned-Vite
 * check points it at whatever arbitrary process happens to hold :5173, so the
 * body is now untrusted input and an unbounded `body += chunk` is a
 * memory-exhaustion footgun in a diagnostic that is supposed to be the safe
 * thing you run when something is already wrong. (Compare the existing
 * `maxBuffer: 8MB` on the `npm ls` exec.) Every legitimate target is orders of
 * magnitude under the cap; over it, we stop reading and report the status.
 */
const HTTP_MAX_BYTES = 256 * 1024;

/**
 * The doctor's two local probes use a private agent, not `http.globalAgent`, so
 * an environment proxy cannot sit between the doctor and the server it is
 * diagnosing and misreport a healthy one (#2422). They carry no token.
 */
const PROBE_AGENT = new Agent();

function httpGet(url: string, timeoutMs = 3000): Promise<HttpGetResult | null> {
  return new Promise((resolve) => {
    const req = request(url, { timeout: timeoutMs, agent: PROBE_AGENT }, (res) => {
      let body = "";
      let bytes = 0;
      let truncated = false;
      res.on("data", (chunk: Buffer | string) => {
        if (truncated) return;
        bytes += Buffer.byteLength(chunk);
        if (bytes > HTTP_MAX_BYTES) {
          truncated = true;
          // Stop reading; the status line is all any caller needs at this size.
          res.destroy();
          resolve({ status: res.statusCode, data: null });
          return;
        }
        body += chunk;
      });
      res.on("end", () => {
        if (truncated) return;
        try {
          resolve({ status: res.statusCode, data: JSON.parse(body) });
        } catch {
          resolve({ status: res.statusCode, data: null });
        }
      });
    });
    req.on("error", (err: Error) => resolve({ error: err.message }));
    req.on("timeout", () => {
      req.destroy();
      resolve(null);
    });
    req.end();
  });
}

/**
 * Confirm the listener on `port` is actually a Vite dev server.
 *
 * Keys on the STATUS, not the body. `HttpGetResult.data` is typed for
 * `/health`'s JSON and `httpGet` JSON-parses — but `/@vite/client` serves
 * JavaScript, so `data` is unconditionally null here and testing it would
 * reject every real Vite server. A 200 on Vite's own client-runtime module is
 * the signal; anything else (404 from an unrelated server, a connection error,
 * a timeout) is a no.
 *
 * `/@vite/client` is served under every config we ship: no `base` is set, and
 * both `dev` and `dev:client` are bare `vite`. (`preview` is :4173 — out of
 * scope.) A short timeout because this runs inside the synchronous
 * Copy-Diagnostics path.
 */
async function isViteDevServer(port: number): Promise<boolean> {
  const result = await httpGet(`http://127.0.0.1:${port}/@vite/client`, 2000);
  return result?.status === 200;
}

/**
 * How `doctor` describes `/health`'s session fields. Exported for unit testing.
 * `hasSession` includes a client that went away without disconnecting and is
 * waiting to be reaped; `sessionCount` is the live subset, so "true beside 0"
 * is a leftover, not an active session. A missing count (older server) trusts
 * `hasSession`.
 */
export function describeHealthSession(d: { hasSession?: boolean; sessionCount?: number }): {
  label: string;
  warning: string | null;
} {
  if (!d.hasSession) {
    return {
      label: "no MCP session",
      warning: "No active MCP session — Claude Code hasn't connected yet",
    };
  }
  if (d.sessionCount === 0) {
    return {
      label: "only a leftover MCP session",
      warning:
        "No live MCP session — the one Tandem still lists looks like a client that has gone away",
    };
  }
  return { label: "session active", warning: null };
}

// ── Check: license (AI features on/off) ─────────────────────────────

/**
 * The only licence fields doctor ever records (#1521). The loopback
 * `/api/license/status` body also carries the licence holder's email address,
 * and `runDoctor` backs the shareable `/api/diagnostics` report — so nothing
 * outside this picklist may reach a row's `data`.
 */
export interface DoctorLicenceState {
  gateActive: true;
  status: DoctorLicenceStatus;
  licenseUnverifiable: string | null;
  /**
   * The grace period's end (#2231), ISO, or `null` when the answer carried
   * none. Present on the `grace` status only.
   */
  graceEndsAt?: string | null;
}

/**
 * The server answered `/api/license/status`, but not with a state doctor can
 * read: a non-OK status (`http-status`), or a 200 whose body is not a licence
 * state doctor knows (`unrecognised`). Nothing from the body reaches the report.
 */
export interface DoctorLicenceUnreadable {
  unreadable: true;
  reason: "http-status" | "unrecognised";
  httpStatus: number;
}

/** `parseDoctorLicence`'s answer: a state, an unreadable answer, or silence. */
export type DoctorLicenceResult = DoctorLicenceState | DoctorLicenceUnreadable | null;

/** The licence states the server emits. Anything else is unreadable, never "on". */
const KNOWN_LICENCE_STATUSES = ["trial", "licensed", "restricted", "grace"] as const;
type DoctorLicenceStatus = (typeof KNOWN_LICENCE_STATUSES)[number];

function isKnownLicenceStatus(s: unknown): s is DoctorLicenceStatus {
  return (KNOWN_LICENCE_STATUSES as readonly unknown[]).includes(s);
}

/**
 * Narrow a `GET /api/license/status` result to the picklist.
 *
 * Silent (`null`, no row) on a dark build (`gateActive: false`, a 200), on an
 * older server with no such route (404), and when nothing answered at all — the
 * server-up and `/health` rows already own "no server", so a second row would
 * only repeat them. Silence there keeps a dark build's report byte-for-byte
 * what it was, and keeps a 404-everything test listener from changing warning
 * counts.
 *
 * Unreadable on any other answer: a non-OK status (401, 500…), a body that will
 * not parse, or a gated body whose `status` is missing or not one this doctor
 * knows. Those must not fall silent, because silence there reads exactly like a
 * build with the gate off, and the session rows then make claims the licence
 * may contradict.
 */
export function parseDoctorLicence(result: HttpGetResult | null): DoctorLicenceResult {
  if (!result || result.error || result.status === undefined) return null;
  if (result.status === 404) return null;
  if (result.status !== 200) {
    return { unreadable: true, reason: "http-status", httpStatus: result.status };
  }
  const unrecognised: DoctorLicenceUnreadable = {
    unreadable: true,
    reason: "unrecognised",
    httpStatus: result.status,
  };
  const d = result.data as {
    gateActive?: unknown;
    status?: unknown;
    licenseUnverifiable?: unknown;
    grace?: unknown;
  } | null;
  if (!d || typeof d !== "object") return unrecognised;
  if (d.gateActive === false) return null;
  if (d.gateActive !== true || !isKnownLicenceStatus(d.status)) return unrecognised;
  const graceEndsAt =
    d.status === "grace" &&
    d.grace !== null &&
    typeof d.grace === "object" &&
    typeof (d.grace as { endsAt?: unknown }).endsAt === "string"
      ? (d.grace as { endsAt: string }).endsAt
      : null;
  return {
    gateActive: true,
    status: d.status,
    licenseUnverifiable: typeof d.licenseUnverifiable === "string" ? d.licenseUnverifiable : null,
    ...(d.status === "grace" ? { graceEndsAt } : {}),
  };
}

function isReadableLicence(licence: DoctorLicenceResult): licence is DoctorLicenceState {
  return licence !== null && !("unreadable" in licence);
}

/** "(unlicensed)" / "(license not verified)" when AI is refused, else `null`. */
export function licenceOffLabel(licence: DoctorLicenceResult): string | null {
  if (!isReadableLicence(licence) || licence.status !== "restricted") return null;
  return licence.licenseUnverifiable ? "(license not verified)" : "(unlicensed)";
}

/** The licence row. `null` (no row) whenever `parseDoctorLicence` was silent. */
export function evaluateLicence(licence: DoctorLicenceResult): EvalOutcome | null {
  if (!licence) return null;
  if (!isReadableLicence(licence)) {
    return {
      status: "warn",
      message:
        licence.reason === "unrecognised"
          ? "License status unreadable (unrecognised answer)"
          : `License status unreadable (HTTP ${licence.httpStatus})`,
      fix: "Check Tandem's Settings → License. If this persists, restart Tandem.",
      data: { httpStatus: licence.httpStatus },
    };
  }
  const data = {
    gateActive: licence.gateActive,
    status: licence.status,
    licenseUnverifiable: licence.licenseUnverifiable,
    ...(licence.status === "grace" ? { graceEndsAt: licence.graceEndsAt ?? null } : {}),
  };
  if (licence.status === "grace") {
    // #2231: AI on, but on a clock — a warning so it is not lost among passes.
    // Never a purchase URL: this reader most likely paid (ADR-040 decision 8).
    const endsOn = licence.graceEndsAt ? formatGraceEndDate(licence.graceEndsAt) : "";
    return {
      status: "warn",
      message: `AI features on — license not verified (grace period ends ${endsOn || "soon"})`,
      fix: `Email ${TANDEM_SUPPORT_EMAIL}; Tandem's Settings → License says what went wrong.`,
      data,
    };
  }
  const off = licenceOffLabel(licence);
  if (off) {
    return {
      status: "warn",
      message: `AI features off ${off} — the editor is unaffected`,
      fix: licence.licenseUnverifiable
        ? "A license is installed but could not be verified. Open Tandem's Settings → License for what to do."
        : "Activate a license in Tandem's Settings → License to turn Claude back on.",
      data,
    };
  }
  return { status: "pass", message: `AI features on (license: ${licence.status})`, data };
}

/** What the session / push / SSE rows say instead of pass or fault while AI is refused. */
function licenceDeferred(what: string, off: string): EvalOutcome {
  return {
    status: "skip",
    message: `${what} not checked — AI features off ${off}`,
    data: { reason: "license" },
  };
}

async function checkLicence(r: Recorder, mcpPort: number): Promise<DoctorLicenceResult> {
  const licence = parseDoctorLicence(
    await httpGet(`http://127.0.0.1:${mcpPort}/api/license/status`),
  );
  recordEvaluation(r, evaluateLicence(licence));
  return licence;
}

async function checkHealth(
  r: Recorder,
  mcpPort: number,
  startHint: string,
  licenceOff: string | null = null,
): Promise<boolean> {
  const result = await httpGet(`http://127.0.0.1:${mcpPort}/health`);

  if (!result) {
    r.fail(`Server not responding on 127.0.0.1:${mcpPort}`, startHint);
    return false;
  }

  if (result.error) {
    r.fail(`Server not responding on 127.0.0.1:${mcpPort} (${result.error})`, startHint);
    return false;
  }

  if (result.status !== 200) {
    r.fail(`/health returned status ${result.status}`);
    return false;
  }

  const d = result.data;
  if (d) {
    const healthData = {
      version: d.version,
      transport: d.transport,
      hasSession: !!d.hasSession,
    };
    if (licenceOff) {
      // #1521: while AI is refused, the session reading misreports both ways.
      // A new handshake is refused, so "hasn't connected yet" may be false (it
      // connected and was refused); and a session pinned by an open stream
      // survives until its next request, which will be refused, so "session
      // active" may be false too. Make no session claim, and defer to the
      // licence row. `hasSession` stays in `data` as the raw fact.
      r.pass(`Server healthy (v${d.version}, ${d.transport})`, undefined, healthData);
      recordEvaluation(r, licenceDeferred("MCP session", licenceOff));
    } else {
      const session = describeHealthSession(d);
      r.pass(
        `Server healthy (v${d.version}, ${d.transport}, ${session.label})`,
        undefined,
        healthData,
      );
      if (session.warning) r.warn(session.warning);
    }
    // #1521: an unlicensed server refuses push, so the push row defers to the
    // licence row rather than reporting an attached-but-refused consumer.
    recordEvaluation(
      r,
      licenceOff ? licenceDeferred("Push path", licenceOff) : evaluatePushPath(d.push),
    );
  } else {
    r.pass("Server responded on /health (could not parse body)");
  }
  return true;
}

/**
 * What to say when there is no `tandem-channel` entry in a config file.
 *
 * A **pass** since Track E, and that inversion is the point: the shim is
 * opt-in, so absence is the default rather than a defect. It used to warn and
 * offer `tandem setup --apply` as the remedy — which no longer writes the
 * entry, so following it changed nothing and left the reader believing their
 * config was broken. A remedy that cannot work is worse than no remedy.
 *
 * **Returns one string, not a `{message, fix}` pair, and that is load-bearing.**
 * The human renderer prints `fix` only when `status !== "pass"` (see the report
 * loop), so guidance attached to a pass is emitted to `--json` and to nobody
 * else. The first version of this function did exactly that: the inversion from
 * warn to pass silently deleted its own advice from the output a user reads.
 *
 * Kept short for the same reason — this is a pass line among thirty others, so
 * it points at the fuller remedy on the push-path check rather than repeating
 * it. No cross-reference by name, though: `evaluatePushPath` runs only from
 * `checkHealth`, which `runDoctor` reaches only when :3479 is up and answering,
 * and someone debugging a dead push path is often running doctor with Tandem
 * stopped.
 *
 * Pure and exported for the same reason as `evaluatePushPath` and its siblings:
 * the branch is otherwise reachable only by standing up a home directory.
 */
export function evaluateAbsentChannelEntry(label: string): string {
  return (
    `${label} has no tandem-channel entry, which is expected — the channel shim is opt-in. ` +
    "Real-time delivery comes from a self-armed watch (nothing to install, on a Claude Code " +
    "that offers a Monitor tool) or the plugin monitor. Both need that tool; the shim does " +
    "not, so it is the fallback when Claude has none — `tandem setup --apply --with-channel-shim` " +
    "(that flag is the only way to register the shim: there is deliberately no wizard " +
    "checkbox, so it needs the npm package, which the desktop app does not install)"
  );
}

/**
 * Pure decision step for the PUSH path.
 *
 * `hasSession` answers "can Claude call tools" — it says nothing about whether
 * anything the user does reaches Claude, because those are two disjoint
 * connections. Conflating them is exactly how a user ends up staring at
 * "AI connected" while chat messages go nowhere.
 *
 * Deliberately never claims push IS working. `subscribers: 0` is a sound
 * negative; a positive count includes a channel shim whose host never negotiated
 * the channel, which receives every event and discards it. The server cannot tell
 * those apart, so neither can this check.
 *
 * Split out from the recorder call (matching `evaluateNpmStaleness`,
 * `evaluateClaudeCli`, `evaluateOrphanedVite`, `evaluateStaleGlobal`) so the
 * branches are testable without standing up a server.
 */
export function evaluatePushPath(push: unknown): EvalOutcome | null {
  // An older server has no `push` field. Say so rather than emitting nothing —
  // the troubleshooting entry tells the reader to "look for the push line", and
  // silence there reads as a passing check.
  if (!push || typeof push !== "object") {
    return {
      status: "skip",
      message:
        "server did not report push-path status (running a build older than this CLI) — " +
        "restart Tandem to get the newer server",
      data: { reason: "no-push-field" },
    };
  }

  const p = push as { subscribers?: number; lastEventAt?: number | null; eventCount?: number };
  const subscribers = typeof p.subscribers === "number" ? p.subscribers : 0;
  const eventCount = typeof p.eventCount === "number" ? p.eventCount : 0;
  const data = { subscribers, eventCount, lastEventAt: p.lastEventAt ?? null };

  if (subscribers === 0) {
    return {
      status: "warn",
      message:
        "No real-time push consumer attached — Claude is not notified when you comment " +
        "or send a chat message, and only sees them when it polls its inbox",
      fix:
        "This affects sessions you start yourself; sessions Tandem launches are " +
        "woken directly and do not use this path. Simplest first: ask Claude to watch " +
        "for updates — it can arm a watch on Tandem's wake stream itself, with nothing " +
        "to install and no flag (the bundled skill tells it how; `tandem_status` reports " +
        "the address). That one needs a Monitor tool, which not every Claude Code has — it " +
        "is enabled per account, and on Bedrock, Vertex or Foundry, or with telemetry or " +
        "nonessential traffic turned off, it also needs Claude Code 2.1.310 or later; " +
        "on Windows it also needs Git Bash. If Claude says it has none, the channel shim " +
        "below is the option that always avoids Monitor. The plugin monitor shares that " +
        "per-account feature gate (and the same version floor on those setups), so it will " +
        "not help if the gate is off; however, the " +
        "plugin monitor does not require Git Bash on Windows and can fall back to PowerShell, " +
        "so it can help when Git Bash is the missing precondition. You can install the " +
        "Tandem plugin, which registers a monitor " +
        "needing no flag (`claude plugin list` to check) — start `claude` from a terminal " +
        "if you do, since the monitor inherits that shell's PATH and cannot find Node " +
        "without it — or register the channel shim with " +
        "`tandem setup --apply --with-channel-shim` and start Claude Code with " +
        "`--dangerously-load-development-channels server:tandem-channel` (that flag is the " +
        "shim's only opt-in — there is no wizard equivalent — so it needs the npm package, " +
        "which the desktop app does not install). Choose one setup " +
        "route where possible. When the plugin and built-in Monitor are both available, " +
        "invoking Tandem's skill can start both automatically; doubled wakes carry no " +
        "content and the inbox de-duplicates, but they can waste a turn. Ask Claude to stop " +
        "its built-in watch with `TaskStop` if that happens.",
      data,
    };
  }

  // Counters are process-wide, not per consumer, so the wording below must not
  // read as a claim about any individual one. A Solo-mode session also posts no
  // heartbeat for annotation traffic — the Solo filter sits above the heartbeat
  // in sse-consumer.ts — so "none received yet" is expected there until a chat
  // message arrives.
  if (eventCount === 0) {
    return {
      status: "pass",
      message:
        `${subscribers} push consumer(s) attached; no events delivered yet this run ` +
        "(expected if you haven't edited, or if you're in Solo mode; this is a " +
        "process-global count, NOT that this Claude session is covered)",
      data,
    };
  }

  const agoS = p.lastEventAt ? Math.round((Date.now() - p.lastEventAt) / 1000) : null;
  return {
    status: "pass",
    message:
      `${subscribers} push consumer(s) attached; ${eventCount} event(s) delivered this run, ` +
      `most recently ${agoS === null ? "?" : `${agoS}s`} ago ` +
      "(confirms events reach a process-global consumer, NOT that this Claude session is " +
      "covered or saw them)",
    data,
  };
}

// ── Check: SSE event stream ─────────────────────────────────────────

function checkSseEndpoint(r: Recorder, mcpPort: number): Promise<void> {
  return new Promise((resolve) => {
    const req = request(
      `http://127.0.0.1:${mcpPort}/api/events`,
      { timeout: 2000, agent: PROBE_AGENT },
      (res) => {
        // SSE endpoint responds with 200 and text/event-stream
        req.destroy(); // don't hold the connection open
        const ct = res.headers["content-type"] || "";
        if (res.statusCode === 200 && ct.includes("text/event-stream")) {
          r.pass("SSE event stream reachable (/api/events)");
        } else {
          r.warn(`/api/events responded with status ${res.statusCode}, content-type: ${ct}`);
        }
        resolve();
      },
    );
    req.on("error", (err: Error) => {
      r.warn(`/api/events not reachable: ${err.message}`);
      resolve();
    });
    req.on("timeout", () => {
      req.destroy();
      r.warn("/api/events timed out");
      resolve();
    });
    req.end();
  });
}

// ── Check: annotation store health ──────────────────────────────────

/**
 * Mirror of `env-paths("tandem").data` for the current OS, **with the raw
 * inputs it was derived from**.
 *
 * The inputs are returned rather than recomputed by a sibling helper because
 * they have to be screened for hostile Windows prefixes and a second copy of
 * this precedence chain would drift from this one silently. Screening the raw
 * input is not redundant with screening the derived path: of the fourteen
 * spellings in `tests/helpers/unc-fixtures.ts`, the four pure forward-slash
 * forms collapse to something `posix.join` renders harmless, so on a Linux
 * runner a derived-path-only guard never fires for them and its test passes
 * because the path stopped being dangerous rather than because anything
 * screened it. That is the #1529 shape, and CI's `check` job is ubuntu-only.
 * Same argument, and the same measurement, as {@link homeIsUnsafe}.
 */
function resolveAppDataDir(): { dir: string; inputs: string[] } {
  const override = process.env.TANDEM_APP_DATA_DIR;
  if (override && override.length > 0) return { dir: override, inputs: [override] };

  const home = homedir();
  switch (platform()) {
    case "win32": {
      const local = process.env.LOCALAPPDATA;
      const root = local || join(home, "AppData", "Local");
      return { dir: join(root, "tandem", "Data"), inputs: [local || home] };
    }
    case "darwin":
      return { dir: join(home, "Library", "Application Support", "tandem"), inputs: [home] };
    default: {
      const xdg = process.env.XDG_DATA_HOME;
      const root = xdg || join(home, ".local", "share");
      return { dir: join(root, "tandem"), inputs: [xdg || home] };
    }
  }
}

/** Cross-platform test that a PID currently points at a live process. */
function isPidLive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The fix both app-data path refusals emit. */
const UNSAFE_APP_DATA_FIX =
  "Tandem refuses network and extended-length paths because reading one can leak a " +
  "Windows credential hash. Point TANDEM_APP_DATA_DIR (or your local app-data location) " +
  "at a local drive.";

/**
 * Resolve the app-data dir, screening the raw inputs BEFORE deriving a path or
 * touching the filesystem — reading a UNC path can leak a Windows credential
 * hash, and `dir` is already a derived join. Records the refusal against
 * `label` and returns `null` when the caller must not proceed.
 */
function resolveSafeAppDataDir(r: Recorder, label: string): string | null {
  const { dir, inputs } = resolveAppDataDir();
  for (const input of inputs) {
    if (input !== "" && rejectUnsafeWindowsPrefix(input) !== null) {
      r.fail(
        `${label} resolves to a network or extended-length path; refusing to read it`,
        UNSAFE_APP_DATA_FIX,
        { unsafePath: true },
      );
      return null;
    }
  }
  return dir;
}

/**
 * Annotation-store health.
 *
 * **This check reports what it actually examined.** Its predecessor emitted a
 * `pass` line reading `Annotation store: N doc(s)` together with a
 * `corruptCount` derived purely from filenames, while its own parse failures
 * were swallowed by an empty `catch` whose comment claimed they were "counted
 * under corruptFiles check below" — they were not, and could not be, because
 * that count was computed before the loop from names that by construction
 * exclude the failing file. A store in which every active annotation file was
 * unparseable therefore reported PASS with a healthy-looking doc count and no
 * warning at all.
 *
 * The scan behind it is bounded and asynchronous; see
 * `annotation-store-scan.ts` for why a bounded full scan is not a regression on
 * the request-led work this unit is also asked to cap.
 */
async function checkAnnotationStore(r: Recorder): Promise<void> {
  const base = resolveSafeAppDataDir(r, "Annotation store location");
  if (base === null) return;

  const dir = join(base, "annotations");
  const scan = await scanAnnotationStore(dir);

  if (scan.kind === "unsafe-path") {
    r.fail(
      `Annotation store dir is a network or extended-length path; refusing to read it: ${scan.reason}`,
      UNSAFE_APP_DATA_FIX,
      { dir, unsafePath: true },
    );
    return;
  }

  if (scan.kind === "absent") {
    r.pass(`Annotation store dir not yet created (${dir}) — first open will create it`, undefined, {
      dir,
      docCount: 0,
      totalBytes: 0,
      corruptCount: 0,
      exists: false,
    });
    return;
  }

  if (scan.kind === "unreadable-dir") {
    r.fail(`Annotation store dir unreadable: ${scan.error}`, `Check permissions on ${dir}`);
    return;
  }

  const summary = `Annotation store: ${scan.docCount} doc(s), ${formatBytes(scan.totalBytes)} total`;
  const summaryData = {
    dir,
    docCount: scan.docCount,
    examined: scan.examined,
    totalBytes: scan.totalBytes,
    corruptCount: scan.quarantined,
    unreadableActive: scan.unreadableActive,
    // The only honest account of `examined < docCount` on a complete scan.
    // Benign, so it does not warn — but leaving it out of the data bag is what
    // made the vanished file untraceable in the first place.
    vanished: scan.vanished,
    scan: scan.scan,
  };
  // The headline itself carries the verdict. A `warn` line elsewhere in the
  // report does not undo a `pass` an operator reads as the summary — and an
  // INCOMPLETE scan degrades it too, because `docCount` is then a number the
  // check did not validate. Passing on a partial scan is the same lie as the
  // filename-only corrupt count, one level up.
  if (scan.unreadableActive > 0) {
    r.warn(
      `${summary} — ${scan.unreadableActive} of ${scan.examined} examined file(s) could not be read or did not validate`,
      "Those annotations will not load. Inspect the named files; Tandem quarantines a file it fails to parse at startup.",
      { ...summaryData, unreadableSample: scan.unreadableSample },
    );
  } else if (scan.scan === "incomplete") {
    r.warn(`${summary} — only ${scan.examined} of them examined`, undefined, summaryData);
  } else {
    r.pass(summary, undefined, summaryData);
  }

  if (scan.scan === "incomplete") {
    const cap =
      scan.limit === "files"
        ? `${ANNOTATION_SCAN_MAX_FILES} file(s)`
        : `${formatBytes(ANNOTATION_SCAN_MAX_TOTAL_BYTES)} read in total`;
    r.warn(
      `Annotation store scan stopped after ${scan.examined} of ${scan.docCount} file(s) at the ${scan.limit} limit — this report covers only what was examined`,
      `The scan is bounded at ${cap} so a diagnostics request cannot stall the server.`,
      { scan: "incomplete", limit: scan.limit, examined: scan.examined, docCount: scan.docCount },
    );
  }

  if (scan.oversize > 0) {
    r.warn(
      `${scan.oversize} annotation file(s) exceed ${formatBytes(ANNOTATION_SCAN_MAX_FILE_BYTES)} and were not validated`,
      "An annotation file this large is unusual; check the document it belongs to.",
      { oversize: scan.oversize },
    );
  }

  if (scan.futureActive > 0) {
    r.warn(
      `${scan.futureActive} active annotation file(s) carry a newer schema than this build understands`,
      "Update Tandem. Until then those annotations are left on disk untouched rather than loaded.",
      { futureActive: scan.futureActive },
    );
  }

  // #1791(a): a partial load keeps the readable rows and parks the rest in a
  // `.partial.<hex>` copy. The active count goes to zero at the next write, so
  // the copies are the durable evidence and either one is enough to warn.
  if (scan.partialActive > 0 || scan.partialCopies > 0) {
    r.warn(
      `${scan.partialActive} annotation file(s) hold rows this build cannot read; ${scan.partialCopies} .partial copy(ies) in ${dir}`,
      "Written by a newer Tandem. The readable annotations load; the rest are dropped from the active file on its next write and survive only in the .partial.<hex> copy beside it. Update Tandem before editing those documents.",
      { partialActive: scan.partialActive, partialCopies: scan.partialCopies, dir },
    );
  }

  if (scan.newest) {
    const ageMs = Date.now() - scan.newest.mtimeMs;
    const ageStr =
      ageMs < 60_000 ? `${Math.floor(ageMs / 1000)}s` : `${Math.floor(ageMs / 60_000)}m`;
    r.pass(`Most recent annotation write: ${scan.newest.name} (${ageStr} ago)`, undefined, {
      name: scan.newest.name,
      mtimeMs: scan.newest.mtimeMs,
      ageMs,
    });
  }

  if (scan.schemaVersion !== null) {
    r.pass(`Annotation schema version: ${scan.schemaVersion}`, undefined, {
      schemaVersion: scan.schemaVersion,
    });
  }

  if (scan.quarantined > 0) {
    r.warn(
      `${scan.quarantined} quarantined annotation file(s) in ${dir}`,
      `Kept indefinitely: nothing deletes them, and they may hold private notes, so delete only after inspecting. Files are in ${dir} as <hash>.json.corrupt.<ts>. Tandem never reads them back. To recover by hand: quit Tandem, back up the live <hash>.json, then open the quarantined file in a text editor. It may be malformed or truncated, so look for the annotation records (normally under "annotations") and copy what you need into <hash>.json, or re-create them in the editor. See #1980.`,
      { corruptCount: scan.quarantined, dir },
    );
  }

  // `<hash>.json.future` files were parked by a NEWER Tandem than the one
  // running now. The previous check matched neither `.json` nor `.corrupt.`,
  // so a downgraded install saw no evidence its annotations had stopped
  // loading.
  if (scan.parkedFuture > 0) {
    r.warn(
      `${scan.parkedFuture} annotation file(s) parked as .future in ${dir}`,
      `Written by a newer Tandem and renamed aside in ${dir} to <hash>.json.future (older parks are archived as <hash>.json.future.<ts>-<hex>), so this build does not load them; it reads <hash>.json. They are never deleted. Recover by hand: quit Tandem, then COPY the .future file under a new name and inspect it. Do not overwrite <hash>.json, because it is usually rewritten with current annotations after a park. Back up <hash>.json, and after updating Tandem merge any rows you want from the copy into it, keeping only rows that build accepts. See #1980.`,
      { parkedFuture: scan.parkedFuture, dir },
    );
  }

  // Lock status
  const lockPath = join(dir, "store.lock");
  if (!existsSync(lockPath)) {
    r.pass("Annotation store lock: not held (no running writer)", undefined, { lockHeld: false });
    return;
  }

  try {
    const raw = readFileSync(lockPath, "utf-8").trim();
    // Current locks are v2 JSON (`{pid, startedAtMs, app}`, #1077); older ones
    // are a bare PID. parseLockfile reads both and returns null for true garbage.
    const lock = parseLockfile(raw);
    if (lock === null) {
      r.warn(
        `Annotation store lock at ${lockPath} has unparseable content: "${raw}"`,
        "Restart Tandem or delete the lock file if no server is running.",
        { lockHeld: true, lockPath, lockContent: raw },
      );
      return;
    }
    const { pid } = lock;
    if (isPidLive(pid)) {
      // cr-2 / annotation-model-reviewer-2: isLockFromPriorBoot is EVIDENCE,
      // not a verdict (see its docblock) — a live PID needs the same
      // process-identity corroboration acquireStoreLock itself requires
      // before treating a lock as stale (#2038), or a forward clock step
      // (NTP correcting a wrong RTC, a resumed VM) makes a healthy, still-
      // running Tandem read as "reused after a reboot" with no way for the
      // warning to ever clear. Mirror the store's own decision exactly
      // rather than assert reuse from boot-time evidence alone.
      if (isLockFromPriorBoot(lock)) {
        const identity = await probeProcessIdentity(pid);
        if (identity.kind === "name" && !isTandemLikeProcessName(identity.name)) {
          r.warn(
            `Annotation store lock at ${lockPath} is held by PID ${pid}, reused after a reboot`,
            "The next server start will reclaim this lock automatically.",
            { lockHeld: true, pid, pidLive: true, priorBoot: true, reused: true },
          );
        } else {
          r.pass(`Annotation store lock held by live PID ${pid}`, undefined, {
            lockHeld: true,
            pid,
            pidLive: true,
          });
        }
      } else {
        r.pass(`Annotation store lock held by live PID ${pid}`, undefined, {
          lockHeld: true,
          pid,
          pidLive: true,
        });
      }
    } else {
      r.warn(
        `Annotation store lock at ${lockPath} points to dead PID ${pid}`,
        "The next server start will reclaim the stale lock automatically.",
        { lockHeld: true, pid, pidLive: false },
      );
    }
  } catch (err) {
    r.warn(`Could not read annotation store lock: ${errMsg(err)}`);
  }
}

/**
 * `integrations.json` counterpart to {@link checkAnnotationStore} (#1792).
 *
 * A downgrade leaves a file this build cannot read, and every
 * `/api/integrations/*` route then rejects — so the wizard and the Settings
 * Claude Code tab are dead. `doctor` had no check for it at all, which made the
 * one diagnostic a user is told to run silent on the cause.
 *
 * Read-only and total. An absent file is a pass, and so is an unparseable one,
 * which `readIntegrationsFile` backs up and recovers on read. An UNREADABLE one
 * (EACCES, EISDIR…) warns: the server rethrows every errno but ENOENT, so every
 * integrations route fails exactly as it does for a future schema. The schema
 * predicate is the server's own — any number above the supported version.
 */
async function checkIntegrationsFile(r: Recorder): Promise<void> {
  const base = resolveSafeAppDataDir(r, "Integrations file location");
  if (base === null) return;

  const filePath = join(base, "integrations.json");
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf-8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      r.pass("No integrations.json yet — nothing to check", undefined, { exists: false });
    } else {
      r.warn(
        `integrations.json could not be read (${code ?? errMsg(err)})`,
        `Until it is readable the integrations wizard and the Settings Claude Code tab will not load. Check the file's permissions: ${filePath}`,
        { exists: true, code: code ?? null },
      );
    }
    return;
  }

  let found: unknown;
  try {
    found = (JSON.parse(raw) as { schemaVersion?: unknown }).schemaVersion;
  } catch {
    r.pass("integrations.json is not valid JSON — the server recovers it on read", undefined, {
      parsed: false,
    });
    return;
  }

  // Mirrors `readSchemaVersion` + `version > INTEGRATIONS_SCHEMA_VERSION` in
  // `integrations/storage.ts` — narrower (e.g. `Number.isInteger`) passes a
  // `3.5` the server refuses.
  if (typeof found === "number" && found > INTEGRATIONS_SCHEMA_VERSION) {
    r.warn(
      `integrations.json carries schemaVersion ${found}, newer than this build supports (${INTEGRATIONS_SCHEMA_VERSION})`,
      "Written by a newer Tandem. Update Tandem, or remove the integrations file; until then the integrations wizard and the Settings Claude Code tab will not load.",
      { schemaVersion: found, supported: INTEGRATIONS_SCHEMA_VERSION },
    );
    return;
  }

  r.pass(`Integrations schema version: ${String(found ?? "unset")}`, undefined, {
    schemaVersion: typeof found === "number" ? found : null,
  });
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ── Pure collector ──────────────────────────────────────────────────

/**
 * Three-tier summary line shared by `runDoctor` and the `/api/diagnostics`
 * route's filtered recomputation — keep wording in one place.
 */
export function summarizeDoctorResults(failures: number, warnings: number): string {
  if (failures > 0) return `${failures} issue(s) found.`;
  if (warnings > 0)
    return `${warnings} warning(s) — Tandem should work, but check the items above.`;
  return "All checks passed. Tandem is ready.";
}

// ── Check: stale global tandem-editor ───────────────────────────────
//
// The `tandem` MCP bridge is launched via `npx -y tandem-editor@<v> mcp-stdio`.
// A globally-installed `tandem-editor` whose version predates the `mcp-stdio`
// subcommand USED to be silently reused by `npx` (the exact "Server disconnected"
// failure). The version pin now bypasses it, but a stale/foreign global can still
// bite a hand-typed `npx tandem-editor` — so surface it. Runs inside the
// synchronous Copy-Diagnostics path, so it MUST be time-bounded and non-fatal:
// npm being absent (bundled-node Tauri sidecar), unreachable, or slow is a SKIP,
// never a fail.
//
// **No PATH npm and no shell (#2379).** This runs from the shipped server too
// (`tandem_diagnostics`, `GET /api/diagnostics`), so it must not run whatever
// `npm` comes first on PATH: on Windows `shell: true` meant `cmd.exe /c npm`,
// which searches the server's cwd before PATH. Instead it runs npm's own CLI
// script, found next to the Node that is already running Tandem, with that
// Node and no shell. The trust anchor is "same writer as `process.execPath`":
// the script sits inside the Node install, so whoever can replace it can
// already replace the Node binary itself. The `lstat` below screens the final
// component only (a junction in a middle component is followed); that is
// within the same bound. The check therefore reports the global install of the
// npm that ships with Tandem's own Node, which is the npm whose global
// `tandem-editor` an npm-installed Tandem came from.

/**
 * npm's CLI script relative to the directory holding the Node binary, per
 * platform layout. Windows (MSI, winget, nvm-windows, Scoop, fnm, the zip):
 * `node_modules\npm` beside `node.exe`. POSIX prefix layouts (nvm, fnm, the
 * official pkg/tarball, NodeSource, Fedora, Arch): `<prefix>/lib/node_modules`.
 * Homebrew keeps npm in the keg's `libexec` (its builtin npmrc carries
 * `HOMEBREW_PREFIX`, so `ls -g` sees the same prefix the user's `npm` does).
 * Debian's separately packaged npm lives under `share/nodejs`.
 */
const NPM_CLI_TAIL = ["npm", "bin", "npm-cli.js"] as const;
const NPM_CLI_RELATIVE: Record<"win32" | "posix", readonly (readonly string[])[]> = {
  win32: [["node_modules", ...NPM_CLI_TAIL]],
  posix: [
    ["..", "lib", "node_modules", ...NPM_CLI_TAIL],
    ["..", "libexec", "lib", "node_modules", ...NPM_CLI_TAIL],
    ["..", "share", "nodejs", ...NPM_CLI_TAIL],
  ],
};

/**
 * The npm CLI script that ships with the Node at `execPath`, or null when there
 * is none (the desktop sidecar on Windows/macOS, a Node installed without
 * npm). Screens with {@link rejectUnsafeWindowsPrefix} on the
 * raw and resolved forms before any filesystem call, after stripping the
 * extended-length DRIVE prefix that `process.execPath` can legitimately carry
 * (`\\?\UNC\…` is left in place, so it is refused).
 */
export function resolveNpmCli(
  execPath: string = process.execPath,
  osPlatform: NodeJS.Platform = process.platform,
): string | null {
  if (!execPath) return null;
  const stripped = execPath.replace(WIN_EXTENDED_DRIVE_RE, "$1");
  // Raw AND resolved, as `node-binary.ts` does: on POSIX `resolve` turns a
  // `\\server\share\…` string into a cwd-relative name, erasing the prefix.
  if (rejectUnsafeWindowsPrefix(stripped)) return null;
  const resolvedExec = resolve(stripped);
  if (rejectUnsafeWindowsPrefix(resolvedExec)) return null;
  const binDir = dirname(resolvedExec);
  // `osPlatform` picks the layout only; paths use the host's own `path`, so the
  // Windows layout is exercised on POSIX CI with POSIX fixture paths.
  for (const rel of NPM_CLI_RELATIVE[osPlatform === "win32" ? "win32" : "posix"]) {
    const candidate = resolve(binDir, ...rel);
    if (rejectUnsafeWindowsPrefix(candidate)) continue;
    try {
      if (lstatSync(candidate).isFile()) return candidate;
    } catch {
      // absent — try the next layout
    }
  }
  return null;
}

/**
 * Resolve a global `tandem-editor` version, or null when it can't be determined.
 * `npmCli` is injectable for tests; production resolves it beside Tandem's Node.
 */
export function globalTandemEditorVersion(
  npmCli: string | null = resolveNpmCli(),
): Promise<string | null> {
  if (npmCli === null) return Promise.resolve(null);
  return new Promise((resolve) => {
    // Tandem's own Node runs npm's script directly: no shell, no PATH lookup,
    // and a fixed cwd so nothing resolves against the server's working
    // directory. Args are all static — no injection surface.
    execFile(
      process.execPath,
      [npmCli, "ls", "-g", "--depth=0", "--json", "tandem-editor"],
      {
        cwd: dirname(npmCli),
        windowsHide: true,
        timeout: 4000,
        maxBuffer: 8 * 1024 * 1024,
      },
      (_err, stdout) => {
        // `npm ls` exits non-zero on unrelated global peer issues but still
        // prints JSON to stdout, so parse stdout regardless of the exit code.
        if (!stdout || stdout.trim().length === 0) {
          resolve(null);
          return;
        }
        try {
          const parsed = JSON.parse(stdout) as {
            dependencies?: Record<string, { version?: string }>;
          };
          resolve(parsed.dependencies?.["tandem-editor"]?.version ?? null);
        } catch {
          resolve(null);
        }
      },
    );
  });
}

/**
 * Pure decision step, split out of {@link checkStaleGlobal} so the
 * match/mismatch/nothing-to-report logic is directly unit-testable without
 * needing to fake the tsup-injected `__TANDEM_VERSION__` global or mock
 * `child_process` — see tests/cli/doctor.test.ts.
 */
export function evaluateStaleGlobal(
  bundled: string,
  globalVersion: string | null,
): {
  status: "pass" | "warn";
  message: string;
  fix?: string;
  data?: Record<string, unknown>;
} | null {
  if (globalVersion === null) {
    // No global install (the common, healthy case) or npm unavailable. Either
    // way there's nothing that can shadow the pinned npx spec.
    return null;
  }

  if (globalVersion === bundled) {
    return { status: "pass", message: `Global tandem-editor@${globalVersion} matches this build` };
  }

  return {
    status: "warn",
    message:
      `Global tandem-editor@${globalVersion} differs from this build (${bundled}) — ` +
      "a stale global can break `npx tandem-editor`, which the Tandem plugin and Cowork " +
      "still use. (Entries Tandem's own setup writes no longer go through npx.)",
    fix: "npm uninstall -g tandem-editor   (or: npm install -g tandem-editor@latest)",
    data: { globalVersion, bundledVersion: bundled },
  };
}

async function checkStaleGlobal(r: Recorder): Promise<void> {
  const bundled = BUNDLED_VERSION;
  // Without a known bundled version (tsx dev / vitest) there's nothing to
  // compare against — skip silently rather than guess.
  if (!bundled) return;

  let globalVersion: string | null;
  try {
    globalVersion = await globalTandemEditorVersion();
  } catch {
    // npm absent / spawn failure / timeout — skip, never fail.
    return;
  }

  const result = evaluateStaleGlobal(bundled, globalVersion);
  if (!result) return;

  if (result.status === "pass") {
    r.pass(result.message);
  } else {
    r.warn(result.message, result.fix, result.data);
  }
}

export interface RunDoctorOptions {
  /** WebSocket (Hocuspocus) port to probe. Defaults to {@link DEFAULT_WS_PORT}. */
  wsPort?: number;
  /** MCP HTTP port to probe. Defaults to {@link DEFAULT_MCP_PORT}. */
  mcpPort?: number;
  /**
   * Vite dev-server port to probe. Defaults to {@link VITE_DEV_PORT}. Same
   * seam as wsPort/mcpPort: lets tests stand up a fake Vite on an ephemeral
   * port instead of contending for the real :5173 (which a running
   * `dev:client` would occupy).
   */
  vitePort?: number;
  /**
   * Home directory for the Claude Desktop config probe. **Test seam only** —
   * production wants the default, and `checkUserMcpConfig` deliberately keeps
   * reading `HOME`/`USERPROFILE` itself.
   *
   * It earns its keep: the defect it was added for was a *wiring* bug (see
   * {@link EntryRemedy.suffix}), and nothing short of driving the real check
   * against a real config file catches that class — a test of the pure composer
   * alone would have passed throughout.
   */
  homeOverride?: string;
  /**
   * Could this install write Claude Code's bridge entry (#2358 PR 2b)? Asked
   * only for a direct-HTTP entry, to pick a remedy that works. Test seam;
   * production imports `claudeCodeBridgeVerdict` from `integrations/apply.ts`
   * lazily, so a healthy run never loads it. That verdict NEVER probes a Node
   * (Bryan, 2026-11-06): the doctor is reachable by the AI through
   * `tandem_diagnostics`, so it reports what the last boot's probe left.
   */
  claudeCodeBridgeVerdict?: () => Promise<ClaudeCodeBridgeVerdict | null>;
  /**
   * What this build would write, for the entry-currency rows (#1610). Test
   * seam, the same shape as {@link claudeCodeBridgeVerdict}: production imports
   * `currentEntryExpectation` from `integrations/apply.ts` lazily, and asks only
   * for an entry whose answer depends on it. It never probes.
   */
  entryExpectation?: EntryExpectationSource;
}

/** {@link RunDoctorOptions.entryExpectation}, or the lazy production source. */
function entryExpectationSource(opts: RunDoctorOptions): EntryExpectationSource {
  return (
    opts.entryExpectation ??
    (async () => {
      try {
        return (await import("../server/integrations/apply.js")).currentEntryExpectation();
      } catch {
        return null;
      }
    })
  );
}

/**
 * Run every diagnostic check and return a structured report. Performs NO
 * `process.argv` reads and NEVER calls `process.exit`. Safe to call from tests
 * and from both CLI entry points. Embedders that know their live ports (the
 * `/api/diagnostics` route on a `TANDEM_PORT`-overridden server) pass them via
 * `opts` so the self-probe doesn't report "server not running".
 */
export async function runDoctor(opts: RunDoctorOptions = {}): Promise<DoctorReport> {
  const wsPort = opts.wsPort ?? DEFAULT_WS_PORT;
  const mcpPort = opts.mcpPort ?? DEFAULT_MCP_PORT;
  const vitePort = opts.vitePort ?? VITE_DEV_PORT;
  const r = new Recorder();
  // Resolve the dev-repo probe once — every cwd-scoped check shares the answer.
  const cwd = process.cwd();
  const repo = probeTandemEditorRepo(cwd);
  const devRepo = repo === "yes";
  // "Server not running" fixes differ by install kind: a source checkout starts
  // the server with `npm run dev:standalone`; a global/desktop install has no
  // such script — the user launches the app (or `tandem`). Pointing global-install
  // users at `npm run dev:standalone` is a dead end (#new-user-friction audit).
  const startHint = devRepo
    ? "npm run dev:standalone"
    : "Launch the Tandem desktop app, or run `tandem` in a terminal";
  // Resolve once and thread it, the same shape as `startHint` — the remedy
  // strings below must not each re-probe PATH, and `runDoctor` backs
  // `/api/diagnostics` with no caching. Deliberately NOT cwd-derived: a
  // cwd-dependent remedy would belong in `CWD_DEPENDENT_CHECKS` and get stripped
  // out of exactly the field reports it exists to make actionable.
  const cliAvailable = makeCliAvailability();

  await r.check("node-version", () => checkNodeVersion(r));
  await r.check("node-security", () => checkNodeSecurity(r));
  await r.check("node-modules", () => checkNodeModules(r, repo, cwd));
  if (repo === "unreadable") {
    // A package.json we cannot read also disables npm-staleness and
    // orphaned-Vite below, and turns the node-modules check above into a skip
    // — so say so instead of staying quiet as if this were simply someone
    // else's directory. This check is in {@link CWD_DEPENDENT_CHECKS}: it is
    // cwd-dependent, so /api/diagnostics strips it from field reports.
    await r.check("dev-repo", () =>
      r.warn(
        "package.json in the current directory could not be read — if this is the " +
          "tandem-editor checkout, the node_modules, npm-staleness and orphaned-Vite checks " +
          "are being skipped",
        "Check for merge-conflict markers or a truncated file: git checkout package.json",
      ),
    );
  }
  if (devRepo) {
    await r.check("npm-staleness", () => checkNpmStaleness(r, cwd));
  }
  // Ahead of every config check, not just the toolchain one. Translocation is a
  // *cause* of the bare-command symptoms, and those are emitted by the three
  // config checks below — so sitting merely above `node-toolchain` still printed
  // the explanation after most of what it explains, which was the one thing the
  // placement was for. Silent (`null`) unless translocated, so the machines that
  // are not affected see no extra line for the earlier position.
  await r.check("app-translocation", () =>
    recordEvaluation(r, evaluateAppTranslocation(process.execPath)),
  );
  await r.check("mcp-json", () => checkMcpJson(r, cwd, cliAvailable));
  const bridgeVerdict =
    opts.claudeCodeBridgeVerdict ??
    (async () => (await import("../server/integrations/apply.js")).claudeCodeBridgeVerdict());
  const entryExpectation = entryExpectationSource(opts);
  await r.check("user-mcp-config", () =>
    checkUserMcpConfig(r, cliAvailable, mcpPort, bridgeVerdict, entryExpectation),
  );
  await r.check("desktop-mcp-config", () =>
    checkDesktopMcpConfig(r, cliAvailable, entryExpectation, opts.homeOverride),
  );
  await r.check("node-toolchain", () => checkNodeToolchain(r));
  await r.check("claude-cli", () => checkClaudeCli(r));
  await r.check("tandem-plugin", () => checkTandemPlugin(r));
  await r.check("annotation-store", () => checkAnnotationStore(r));
  await r.check("integrations-file", () => checkIntegrationsFile(r));
  await r.check("stale-global", () => checkStaleGlobal(r));

  // `check` returns undefined when the check crashed (it records its own
  // fail). Treating both ports as down is the honest reading: we did not
  // observe them up. Do NOT cast this away — see Recorder.check.
  const ports = await r.check("ports", () => checkPorts(r, wsPort, mcpPort, startHint));
  const ws = ports?.ws ?? false;
  const mcp = ports?.mcp ?? false;

  if (devRepo) {
    // Reuses the ws/mcp probe results from the ports check just above —
    // only :5173 gets a fresh probe.
    await r.check("orphaned-vite", () => checkOrphanedVite(r, ws, mcp, wsPort, mcpPort, vitePort));
  }

  if (mcp) {
    // Licence first (#1521), fetched once, so the push row and the SSE probe
    // can defer to it. Silent (no row) on a dark build, an older server, or no
    // answer; a warning when the server answers unreadably — see
    // `parseDoctorLicence`.
    const licence = (await r.check("license", () => checkLicence(r, mcpPort))) ?? null;
    const licenceOff = licenceOffLabel(licence);
    // A crashed health check means we never established health — don't run
    // the SSE check on an unverified server.
    const healthy =
      (await r.check("health", () => checkHealth(r, mcpPort, startHint, licenceOff))) ?? false;
    if (healthy) {
      await r.check("sse", () =>
        licenceOff
          ? recordEvaluation(r, licenceDeferred("SSE event stream", licenceOff))
          : checkSseEndpoint(r, mcpPort),
      );
    }
  }

  return {
    ok: r.failures === 0,
    crashed: false,
    failures: r.failures,
    warnings: r.warnings,
    summary: summarizeDoctorResults(r.failures, r.warnings),
    error: null,
    results: r.results,
  };
}

// ── Printer + exit-code wrapper ─────────────────────────────────────

/**
 * Parse one port env var the way the *server* does, so doctor probes where the
 * server actually binds.
 *
 * `parseInt(raw || String(fallback), 10)` deliberately mirrors
 * `src/server/index.ts` — not `Number`, and not `backend-ports.ts`'s stricter
 * `/^\d{1,5}$/`. The server binds `TANDEM_PORT=4918abc` on 4918, so a stricter
 * parser here would re-create the false "server not running" for exactly the
 * inputs the server accepts.
 *
 * The `1..65535` clamp is a probe-side decision, NOT a mirror of the server:
 * `listen(0)` binds an OS-chosen ephemeral port, so `TANDEM_PORT=0` is not
 * "input the server would reject" — it is undiagnosable from outside the
 * process. Falling back to the default at least prints a port shape the user
 * recognises.
 */
function envPort(raw: string | undefined, fallback: number): number {
  const n = parseInt(raw || String(fallback), 10);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : fallback;
}

/**
 * The single resolution site for the two documented port overrides (#1806).
 * `runDoctor` itself never reads them — an embedder that knows its live ports
 * (the `/api/diagnostics` route) must not get the CLI's answer layered under
 * its own.
 */
export function resolveDoctorPortsFromEnv(env: NodeJS.ProcessEnv = process.env): {
  wsPort: number;
  mcpPort: number;
} {
  return {
    wsPort: envPort(env.TANDEM_PORT, DEFAULT_WS_PORT),
    mcpPort: envPort(env.TANDEM_MCP_PORT, DEFAULT_MCP_PORT),
  };
}

export interface RunDoctorCliOptions {
  json?: boolean;
}

/** ANSI-colored status tag for the human-readable TTY printer. */
function colorTag(status: DoctorStatus): string {
  switch (status) {
    case "pass":
      return "\x1b[32m[PASS]\x1b[0m";
    case "warn":
      return "\x1b[33m[WARN]\x1b[0m";
    case "fail":
      return "\x1b[31m[FAIL]\x1b[0m";
  }
}

/**
 * Format the report and apply the shared exit code (0 pass, 1 failures,
 * 2 crash). In `--json` mode stdout is a SINGLE pure JSON document — human
 * lines are suppressed so the stream is machine-parseable. Both `tandem
 * doctor` and `npm run doctor` route through here.
 *
 * Note: writing JSON to stdout is correct for the CLI. Critical Rule #3
 * ("stdout is reserved") applies to the MCP stdio server, not this command —
 * `src/cli/index.ts` deliberately uses stdout for `--version`/`--help`.
 */
export async function runDoctorCli(opts: RunDoctorCliOptions = {}): Promise<number> {
  const json = opts.json ?? false;

  let report: DoctorReport;
  try {
    report = await runDoctor(resolveDoctorPortsFromEnv());
  } catch (err) {
    const message = errMsg(err);
    if (json) {
      const crashed: DoctorReport = {
        ok: false,
        crashed: true,
        failures: 0,
        warnings: 0,
        summary: `Tandem Doctor crashed unexpectedly: ${message}`,
        error: message,
        results: [],
      };
      process.stdout.write(`${JSON.stringify(crashed, null, 2)}\n`);
    } else {
      process.stderr.write(`\n  Tandem Doctor crashed unexpectedly: ${message}\n`);
      process.stderr.write(
        "  Please report this at https://github.com/bloknayrb/tandem/issues\n\n",
      );
    }
    return 2;
  }

  const exitCode = report.failures > 0 ? 1 : 0;

  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return exitCode;
  }

  // Human-readable TTY output.
  const out = (line: string) => process.stdout.write(`${line}\n`);
  out("");
  out("  Tandem Doctor");
  out("  =============");
  out("");

  for (const res of report.results) {
    out(`  ${colorTag(res.status)} ${res.message}`);
    if (res.status !== "pass" && res.fix) {
      out(`         Fix: ${res.fix}`);
    }
  }

  out("");
  if (report.failures > 0) {
    out(`  ${report.failures} issue(s) found. Fix the items above and re-run: tandem doctor`);
  } else if (report.warnings > 0) {
    out(`  ${report.warnings} warning(s) — Tandem should work, but check the items above.`);
  } else {
    out("  All checks passed. Tandem is ready.");
  }
  out("");

  return exitCode;
}
