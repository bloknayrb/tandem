#!/usr/bin/env node
/**
 * Every E2E test ran, across the shards CI splits the suite into.
 *
 * Playwright fails a run whose tests fail, but nothing compares what the shards
 * ran with what the suite holds. Two jobs both given `--shard=1/3` would pass
 * with a third of the tests never run. This lists the suite with
 * `playwright test --list` and requires every listed test to carry a result in
 * one of the JSON reports it is given.
 *
 * A report also names tests that never started, with an empty `results`, so
 * being named is not enough. A deliberate `test.skip` does carry a result
 * (`skipped`), and passes: this asks whether the runner reached the test, not
 * whether a skip was right.
 *
 *   node scripts/ci/e2e-shard-anchor.mjs <report.json>... [--shard=N/M]
 *
 * With `--shard`, the list is that shard's, for use inside the shard's own job:
 * re-running that job then repeats the tests, which re-running `check` cannot.
 *
 * Exit 0 = every listed test ran; 1 = some did not; 3 = could not evaluate. The
 * same convention as `vitest-file-anchor.mjs`.
 */

import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { splitArgs } from "./vitest-file-anchor.mjs";

export const EXIT_CANNOT_EVALUATE = 3;

/**
 * Every test in a Playwright JSON report, keyed by its id and project.
 *
 * @param {any} report
 * @returns {Map<string, { title: string, ran: boolean }>}
 */
export function testsIn(report) {
  const tests = new Map();
  const walk = (suite) => {
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests ?? []) {
        tests.set(`${spec.id} ${test.projectId ?? ""}`, {
          title: `${spec.file}:${spec.line} ${spec.title}`,
          ran: (test.results ?? []).length > 0,
        });
      }
    }
    for (const child of suite.suites ?? []) walk(child);
  };
  for (const suite of report?.suites ?? []) walk(suite);
  return tests;
}

/**
 * @param {any} listed the `--list` report
 * @param {any[]} reports the shards' run reports
 * @returns {{ code: 0 | 1 | 3, checked: number, missing: string[] }}
 */
export function compareTests(listed, reports) {
  const expected = testsIn(listed);
  if (expected.size === 0 || reports.length === 0) {
    return { code: EXIT_CANNOT_EVALUATE, checked: 0, missing: [] };
  }
  const ran = new Set();
  for (const report of reports) {
    for (const [key, test] of testsIn(report)) if (test.ran) ran.add(key);
  }
  const missing = [...expected].filter(([key]) => !ran.has(key)).map(([, test]) => test.title);
  return { code: missing.length > 0 ? 1 : 0, checked: expected.size, missing };
}

function readReport(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`cannot read ${file}: ${err instanceof Error ? err.message : err}`);
  }
}

function listTests(repoRoot, shard) {
  const cli = path.join(repoRoot, "node_modules", "@playwright", "test", "cli.js");
  const args = [cli, "test", "--list", "--reporter=json", ...(shard ? [`--shard=${shard}`] : [])];
  // A JSON path in the environment would send the list there instead of stdout,
  // over the run report this is about to be compared with.
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("PLAYWRIGHT_JSON_OUTPUT")) delete env[key];
  const r = spawnSync(process.execPath, args, {
    cwd: repoRoot,
    encoding: "utf8",
    env,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "inherit"],
  });
  if (r.status !== 0) throw new Error(`playwright test --list exited ${r.status}`);
  return JSON.parse(r.stdout);
}

function main() {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  let verdict;
  try {
    const { files, shard, expected } = splitArgs(process.argv.slice(2));
    if (expected) throw new Error("--expected is not supported here");
    if (files.length === 0) throw new Error("no report given");
    const reports = files.map((f) => readReport(path.resolve(repoRoot, f)));
    verdict = compareTests(listTests(repoRoot, shard), reports);
    if (verdict.code === EXIT_CANNOT_EVALUATE) throw new Error("the suite lists no tests");
  } catch (err) {
    console.error(`[e2e-shard-anchor] ${err instanceof Error ? err.message : err}`);
    console.error("[e2e-shard-anchor] The anchor could not evaluate. This is not a pass.");
    process.exit(EXIT_CANNOT_EVALUATE);
  }
  for (const title of verdict.missing) console.error(`[e2e-shard-anchor] DID-NOT-RUN  ${title}`);
  if (verdict.code === 0) console.log(`[e2e-shard-anchor] ${verdict.checked} E2E tests all ran.`);
  else console.error(`[e2e-shard-anchor] ${verdict.missing.length} E2E test(s) never ran.`);
  process.exit(verdict.code);
}

// Realpath, as in perf-smoke-anchor.mjs: reached through a symlink, a plain
// comparison would skip main() and exit 0 having checked nothing.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
