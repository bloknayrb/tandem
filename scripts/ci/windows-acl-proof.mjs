#!/usr/bin/env node
/**
 * #1529 — run the real-`icacls` proofs on a Windows host, and refuse to report
 * success where they could not have executed.
 *
 * The problem this exists for: `tests/server/file-io/doc-backup-acl-repair.test.ts`
 * and the Windows half of `tests/server/integrations/acl-win.test.ts` are the only
 * tests that spawn real `icacls`, and when this was written no CI job ran vitest
 * on Windows: `check` is `ubuntu-latest`. (The advisory `vitest-windows` job,
 * #2397, came later; it accepts a skip and blocks nothing, so this runner stays.)
 * On Linux they skip, vitest exits 0, and — measured — the JSON
 * reporter scores `doc-backup-acl-repair.test.ts` as file status `passed` with a
 * single `skipped` assertion. The suite's signal was indistinguishable from the
 * proof passing.
 *
 * So `vitest run <those files>` is NOT a gate on its own: it is green on every
 * host where the thing under test cannot run. This script is the gate. Every
 * check below exists because its absence produces a green run that proved nothing:
 *
 *   - platform refusal    → an OS-matrix edit (`runs-on: ubuntu-latest`) would
 *                           otherwise skip everything and exit 0.
 *   - `icacls.exe` probe  → a runner image without it fails HERE, by name, rather
 *                           than as an opaque spawn error inside a test.
 *   - per-suite accounting → the decisive one. A whole-file `passed >= 1` check is
 *                           defeated by `acl-win.test.ts`, whose `source contract`
 *                           and `POSIX no-op` describes yield 3 passes on Linux
 *                           with the Windows describe entirely skipped. Each spec
 *                           therefore names the Windows-gated `describe` that MUST
 *                           have run, and that suite must show >=1 passed, 0
 *                           skipped, 0 failed.
 *   - fresh report dir    → a leftover JSON report at a fixed path would be parsed
 *                           as this run's if vitest died before writing one.
 *
 * Deliberately node + vitest only. It does not lint, format or typecheck: the
 * working tree on a Windows checkout is the one place CLAUDE.md's
 * `core.autocrlf` × `.gitattributes eol=lf` hazard bites, and this gate must not
 * be able to go red for a line-ending reason that has nothing to do with ACLs.
 *
 * #2400 added specs that are not about ACLs at all (`icacls: false` below). They
 * use the same accounting for the same reason: they skip themselves on a host
 * with no 8.3 short names or no free drive letter, and only this job turns that
 * skip into a failure.
 *
 * Wired by the `windows-acl-proof` job in `.github/workflows/ci.yml` and pinned by
 * `tests/scripts/windows-acl-proof-wiring.test.ts`, which also runs THIS FILE on
 * the ubuntu leg to prove the platform refusal is real.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * The specs this gate holds at "ran, not skipped", each paired with the
 * Windows-gated `describe` title that must have executed. Most are the
 * real-`icacls` proofs; an entry with `icacls: false` is a Windows-only spec of
 * another kind (#2400's short-name and launcher-flavour tests) that can skip
 * itself on a host missing what it needs. A spec file may appear more than once,
 * with a different `suite` each time.
 *
 * The suite title is the load-bearing half. Pinning a file alone cannot tell a
 * run where the Windows describe was disabled from one where it passed — see the
 * `acl-win.test.ts` case in the header. A rename of either describe fails this
 * gate loudly, which is the intended cost: re-pointing the constant is then a
 * deliberate edit rather than silent drift.
 *
 * `tests/scripts/windows-acl-proof-wiring.test.ts` scans all of `tests/` for test
 * files that spawn real `icacls` and fails if one is missing from this list, or
 * is listed with `icacls: false`.
 */
export const WINDOWS_ACL_PROOF_SPECS = [
  {
    spec: "tests/server/file-io/doc-backup-acl-repair.test.ts",
    suite: "doc-backup — recovery from a pre-#1299 poisoned install",
    realAcl: true,
  },
  {
    spec: "tests/server/integrations/acl-win.test.ts",
    suite: "acl-win — Windows DACL hardening",
    realAcl: true,
  },
  {
    // #2358 PR 2b: the boot sweep's backup slot and temp file are restricted
    // by path while their handles are open, then filled through the handle.
    // Proves both the ACL step on an open file and that the DACL survives.
    spec: "tests/server/integrations/sweep-prepared-acl-win.test.ts",
    suite: "sweep prepared files — Windows ACL proof (#2358 PR 2b)",
    realAcl: true,
  },
  {
    // #2358 PR 3a: the launcher's run files (R1.6) — the SDDL owner check,
    // the directory lock and re-read, and a file or dangling link at a run
    // file's name refused before the create.
    spec: "tests/server/launcher/run-files-acl-win.test.ts",
    suite: "run files — Windows ACL proof (#2358 PR 3a)",
    realAcl: true,
  },
  {
    // #1796. Unlike its two siblings this one is not about #1299's poisoned
    // install: it denies write on the folder a .pmd's Save As writes to and pins that the
    // failure is reported as PERMISSION_DENIED whichever syscall trips on it.
    // Windows-only because the errno differs — `EPERM` here, `EACCES` on POSIX
    // — so the `EPERM` arm in `convert.ts` has no other proof anywhere.
    spec: "tests/server/convert-output-acl-win.test.ts",
    suite: "convert output permissions — Windows ACL proof (#1796)",
    // Stays under the global acl-win mock (tests/setup/acl-win-mock.ts, #2390).
    realAcl: false,
    realAclReason:
      "the proof is a directly spawned `icacls /deny` and the EPERM→PERMISSION_DENIED " +
      "mapping; convert's snapshot runs on a path just found free, so it returns before " +
      "the doc-backup root repair and acl-win is normally not reached at all",
  },
  // #2400. The entries below are not icacls proofs (`icacls: false`). They are
  // here because this is the only job that refuses a skip: their tests need a
  // volume that makes 8.3 short names and a free drive letter for `subst`, and
  // call `ctx.skip()` when the host gives neither. The advisory `vitest-windows`
  // job accepts that skip; the 0-skipped rule below turns it into a failure.
  {
    spec: "tests/server/short-name-documents.win.test.ts",
    suite: "a file named by an 8.3 short path is the same document as by its long path",
    icacls: false,
    realAcl: false,
    realAclReason:
      "the proof is the document key: which id, session file and envelope a short " +
      "spelling opens. The store directory's ACL hardening is not what is under test",
  },
  // `resolver-flavour.test.ts` has no Windows-only describe: its five
  // `it.runIf(WIN)` tests sit in three describes beside cross-platform ones, so
  // each of the three is named. On Windows every test in them must run.
  {
    spec: "tests/server/launcher/resolver-flavour.test.ts",
    suite: "each pair accepts, refuses and spells the same (R3.1)",
    icacls: false,
    realAcl: false,
    realAclReason: "the launcher's cwd resolvers only read paths; nothing sets an ACL",
  },
  {
    spec: "tests/server/launcher/resolver-flavour.test.ts",
    suite: "home confinement and session resume answer as before (R3.3)",
    icacls: false,
    realAcl: false,
    realAclReason: "the launcher's cwd resolvers only read paths; nothing sets an ACL",
  },
  {
    spec: "tests/server/launcher/resolver-flavour.test.ts",
    suite:
      "previewCwdDrift says nothing for Tandem's own bundled folders, whichever spelling each side has (R3.2)",
    icacls: false,
    realAcl: false,
    realAclReason: "the drift preview only reads paths; nothing sets an ACL",
  },
];

/**
 * #2390: every test file runs with `setRestrictiveAcl` mocked by a vitest
 * setup file, so a store directory's fire-and-forget icacls hardening can no
 * longer hold the directory while a teardown deletes it (Windows EBUSY). A spec
 * with `realAcl: true` opts back out with `vi.unmock` and must contain a test
 * with exactly this title, asserting the module it imported is the real one.
 * `evaluateReport` requires that test to have PASSED, so deleting, skipping or
 * disabling it fails this gate rather than letting the proof run over a mock.
 */
export const REAL_ACL_TEST_TITLE = "uses the real acl-win module";

/** Normalize for comparison: the JSON reporter emits native separators. */
const toPosix = (p) => String(p).replace(/\\/g, "/");

/**
 * Pure. Given vitest's JSON report and the declared specs, decide whether the
 * proof actually ran. Split out from the CLI so it can be exercised against
 * synthetic reports — including the all-skipped one this whole file exists to
 * reject — without needing a Windows host.
 *
 * @returns {{ok: boolean, failures: string[], lines: string[]}}
 */
export function evaluateReport({ report, specs }) {
  const failures = [];
  const lines = [];

  if (!report || !Array.isArray(report.testResults)) {
    // Never "nothing to check, therefore fine".
    return { ok: false, failures: ["vitest produced no parseable JSON report"], lines };
  }

  for (const { spec, suite, realAcl } of specs) {
    // A missing or misspelled field would otherwise slip past both branches below.
    if (typeof realAcl !== "boolean") {
      failures.push(`${spec}: \`realAcl\` must be true or false, got ${JSON.stringify(realAcl)}`);
      continue;
    }
    const wanted = toPosix(spec);
    const entries = report.testResults.filter((r) => toPosix(r.name).endsWith(wanted));
    if (entries.length !== 1) {
      failures.push(`${spec}: expected exactly 1 report entry, got ${entries.length}`);
      continue;
    }

    const assertions = entries[0].assertionResults ?? [];
    if (realAcl) {
      const guard = assertions.filter((a) => a.title === REAL_ACL_TEST_TITLE);
      if (guard.length !== 1 || guard[0].status !== "passed") {
        failures.push(
          `${spec}: needs exactly one passed test titled ${JSON.stringify(REAL_ACL_TEST_TITLE)} ` +
            `(found ${guard.map((a) => a.status).join(", ") || "none"}); without it the proof ` +
            `may have run over the global acl-win mock`,
        );
      }
    }
    const inSuite = assertions.filter((a) => (a.ancestorTitles ?? []).includes(suite));
    if (inSuite.length === 0) {
      failures.push(
        `${spec}: the Windows-gated suite ${JSON.stringify(suite)} produced no results — ` +
          `renamed, removed, or never collected`,
      );
      continue;
    }

    const count = (status) => inSuite.filter((a) => a.status === status).length;
    const passed = count("passed");
    // vitest's JSON reporter emits "skipped"; jest-compatible consumers also see
    // "pending". Count both so a reporter change cannot launder a skip into a
    // status this gate does not recognise.
    const skipped = count("skipped") + count("pending");
    const failed = count("failed");
    lines.push(`${spec} :: ${suite} — passed=${passed} skipped=${skipped} failed=${failed}`);

    if (passed < 1) {
      failures.push(`${spec}: ${suite} executed no passing test body (skipped=${skipped})`);
    }
    if (skipped > 0) {
      failures.push(
        `${spec}: ${suite} skipped ${skipped} test(s) — on a Windows host it must run in full`,
      );
    }
    if (failed > 0) {
      failures.push(`${spec}: ${suite} had ${failed} failing test(s)`);
    }
  }

  if (report.success !== true) {
    failures.push("vitest reported success=false for the run");
  }

  return { ok: failures.length === 0, failures, lines };
}

function fail(message) {
  console.error(`windows-acl-proof: ${message}`);
  process.exit(1);
}

function main() {
  // 1. The refusal that makes an OS-matrix edit fail red instead of green.
  if (process.platform !== "win32") {
    fail(
      `refusing to report success on platform "${process.platform}". These specs are ` +
        `Windows-gated: on any other host they all skip and vitest exits 0, which is the ` +
        `exact vacuity this gate exists to prevent (#1529). Run it on windows-latest.`,
    );
  }

  // 2. The tool the proof is a proof ABOUT.
  const icacls = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe");
  if (!existsSync(icacls)) {
    fail(`icacls.exe not found at ${icacls}; the real-icacls proof cannot be evaluated here`);
  }

  // 3. Named specs must exist. `vitest run` already exits 1 on "No test files
  //    found", but that message does not say WHICH declared spec vanished.
  for (const { spec } of WINDOWS_ACL_PROOF_SPECS) {
    if (!existsSync(path.join(ROOT, spec))) {
      fail(`declared spec ${spec} does not exist`);
    }
  }

  const vitestEntry = path.join(ROOT, "node_modules", "vitest", "vitest.mjs");
  if (!existsSync(vitestEntry)) {
    fail(`vitest entry not found at ${vitestEntry}; run \`npm ci\` first`);
  }

  // 4. Fresh directory per run: a leftover report at a fixed path would be read
  //    as this run's result if vitest died before writing one.
  const reportDir = mkdtempSync(path.join(tmpdir(), "windows-acl-proof-"));
  const reportPath = path.join(reportDir, "report.json");

  try {
    const proc = spawnSync(
      process.execPath,
      [
        vitestEntry,
        "run",
        "--reporter=default",
        "--reporter=json",
        `--outputFile.json=${reportPath}`,
        // A spec listed once per suite is still one file to vitest.
        ...new Set(WINDOWS_ACL_PROOF_SPECS.map(({ spec }) => spec)),
      ],
      { cwd: ROOT, stdio: "inherit" },
    );

    if (!existsSync(reportPath)) {
      fail(`vitest wrote no JSON report to ${reportPath} (exit ${proc.status})`);
    }

    let report;
    try {
      report = JSON.parse(readFileSync(reportPath, "utf-8"));
    } catch (err) {
      fail(`vitest's JSON report is unparseable: ${err.message}`);
    }

    const { ok, failures, lines } = evaluateReport({
      report,
      specs: WINDOWS_ACL_PROOF_SPECS,
    });
    for (const line of lines) console.log(`windows-acl-proof: ${line}`);

    // Checked separately from the report: a report that looks healthy while
    // vitest exited non-zero (an unhandled rejection, a worker crash) must not
    // pass.
    if (proc.status !== 0) {
      fail(`vitest exited ${proc.status}`);
    }
    if (!ok) {
      for (const failure of failures) console.error(`windows-acl-proof: ${failure}`);
      fail("a registered Windows-gated suite did not execute as required");
    }

    console.log("windows-acl-proof: OK — every registered Windows-gated suite ran in full");
  } finally {
    rmSync(reportDir, { recursive: true, force: true });
  }
}

// Only run when invoked as a script, so the wiring test can import the exports.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
