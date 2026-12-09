#!/usr/bin/env node
/**
 * The `perf-harness-smoke` job's anchor (#1825, ADR-051).
 *
 * Playwright exits 0 when every test is skipped, so a `test.skip`, a
 * `.fixme`, a `--grep` or a `testIgnore` that stops the perf spec running
 * would leave the job green while it ran nothing. This reads the JSON report
 * the run step writes and requires exactly what a real smoke produces: one
 * test, passed, none skipped, failed or flaky, and that one test carrying the
 * `perf-smoke` annotation, which `tests/perf/performance.spec.ts` adds only
 * when smoke mode is actually on (so a run whose CI variable was lost, which
 * would enforce timings on a shared runner, is refused here rather than
 * reading as the smoke).
 *
 * Usage: node scripts/ci/perf-smoke-anchor.mjs <report.json>
 * Exit 0: the smoke ran. Exit 1: it did not, with the reason on stderr.
 */
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const SMOKE_ANNOTATION = "perf-smoke";

/** Every annotation type anywhere in the report, test- and result-level. */
function annotationTypes(node, out = []) {
  if (Array.isArray(node)) {
    for (const item of node) annotationTypes(item, out);
  } else if (node && typeof node === "object") {
    if (Array.isArray(node.annotations)) {
      for (const a of node.annotations) if (a && typeof a.type === "string") out.push(a.type);
    }
    for (const value of Object.values(node)) annotationTypes(value, out);
  }
  return out;
}

/** @returns {string[]} the reasons the report is not a completed smoke; empty when it is. */
export function evaluateReport(report) {
  const stats = report?.stats;
  if (!stats || typeof stats !== "object") return ["the report has no `stats` block"];
  const problems = [];
  const want = { expected: 1, skipped: 0, unexpected: 0, flaky: 0 };
  for (const [key, value] of Object.entries(want)) {
    if (stats[key] !== value) problems.push(`stats.${key} is ${stats[key]}, expected ${value}`);
  }
  if (!annotationTypes(report.suites ?? []).includes(SMOKE_ANNOTATION)) {
    problems.push(`no test carries the \`${SMOKE_ANNOTATION}\` annotation, so smoke mode was off`);
  }
  return problems;
}

function main(argv) {
  const file = argv[2];
  if (!file) {
    console.error("usage: perf-smoke-anchor.mjs <report.json>");
    return 1;
  }
  let report;
  try {
    report = JSON.parse(readFileSync(file, "utf-8"));
  } catch (err) {
    console.error(`perf-smoke-anchor: cannot read ${file}: ${err.message}`);
    return 1;
  }
  const problems = evaluateReport(report);
  if (problems.length > 0) {
    console.error("perf-smoke-anchor: the perf harness smoke did not run as required:");
    for (const p of problems) console.error(`  - ${p}`);
    return 1;
  }
  console.log("perf-smoke-anchor: 1 test ran and passed in smoke mode");
  return 0;
}

// Realpath on both sides, as knip-ratchet.mjs does: the ESM loader resolves
// symlinks for import.meta.url while argv[1] stays as typed, and a mismatch
// here would skip main() and exit 0 having checked nothing.
function realpathOrNull(candidate) {
  if (!candidate) return null;
  try {
    return realpathSync(candidate);
  } catch {
    return null;
  }
}
const invokedPath = realpathOrNull(process.argv[1]);
if (invokedPath !== null && invokedPath === realpathOrNull(fileURLToPath(import.meta.url))) {
  process.exit(main(process.argv));
}
