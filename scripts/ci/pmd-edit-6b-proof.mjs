#!/usr/bin/env node
/**
 * The 6b gate (ADR-063 rule 7): runs the page-editing end-to-end check for one
 * leg (`PMD_EDIT_LEG`) and refuses to report success unless every test that
 * leg must run reports passed. Playwright's own exit code is not enough: a
 * spec that skips, a test renamed away or a leg that defines fewer tests all
 * exit 0. So, as `windows-acl-proof.mjs` does for its specs:
 *
 *   - the report is deleted first, so a leftover one is never judged;
 *   - each leg names the tests it must run (`LEG_TESTS`), and each must be
 *     present once, with every result passed and none skipped or flaky;
 *   - no test outside that list may run either (a new test joins the list);
 *   - the project in the report must be the leg asked for;
 *   - `PMD_EDIT_BROWSER` (a run by hand on another Chromium) is refused, so a
 *     green report always comes from the leg's own browser.
 *
 * The first test of every leg asserts the window reads itself as the leg's
 * engine and that the server lit exactly that engine.
 *
 * Wired by the `pmd-edit-6b` job in `.github/workflows/ci.yml`; pinned, with
 * `judge` driven on crafted reports, by `tests/scripts/pmd-edit-6b-wiring.test.ts`.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const REPORT = path.join(ROOT, "test-results", "pmd-edit-6b.json");
export const CONFIG = "tests/pmd-edit/playwright.config.ts";

const ENGINE_TEST = "the window is this leg's engine, and the server lit it";
const EDITING_TESTS = [
  "places every word on its record at zoom 1",
  "places every word at every checked zoom step",
  "an unchecked zoom offers no editing",
  "the caret crosses gaps and follows the engine's lines",
  "at a paired block's start, below its first spacer, the caret and typing stay on the text",
  "typing settles and the block pairs again",
  "Enter at a soft line end's end, then typing, keeps the letters in order",
  "Enter at a soft line end's start, then typing, keeps the letters in order",
  "Enter at a list item's end: the new item is drawn where the layout then puts it",
  "a comment from Claude, then an edit elsewhere: the re-layout places every word",
  "edits from Claude and from another window pair again",
];

/** The long-document tests (`far-pages.spec.ts`), on the Edge leg. */
const FAR_TESTS = [
  "far pages: the layout at the page limit is quick enough to edit, timings printed",
  "far pages: a far page edits in place",
  "far pages: a far page shows its text, in black, before its drawing",
  "far pages: no drawing of another layout is shown, and a re-layout keeps the page in view drawn",
  "far pages: after a save with no edit, a far page still loads its drawing",
  "far pages: deleting a hidden block on an undrawn page waits for it, with a note",
  "far pages: Select All then Delete from page 1 still deletes",
  "far pages: typed text takes the page's ink in the dark and Console themes",
  "far pages: a second document laid out mid-scroll, then far pages still load",
  "far pages: a block Claude edits on a far page flows until the next layout",
  "far pages: drawings are released and reloaded, at most 40, every released URL revoked",
];

/** The samples (`samples.spec.ts`), on the Edge leg. */
const SAMPLE_TESTS = [
  "1-service-agreement.pmd",
  "2-garden-newsletter.pmd",
  "4-invoice.pmd",
  "5-signup-form.pmd",
  "7-everyday-plan.pmd",
  "article.pmd",
  "report.pmd",
]
  .map((f) => `samples: ${f} opens in the mode, places its words, and keeps typing in its block`)
  .concat(
    "samples: a typed caption stays centred, and a first-column paragraph in its column",
    "samples: a click on a table opens the Text view with the caret in that table",
    "samples: a paragraph turned into a list stays on the page and lays out again",
    "samples: lists and quotes are edited on the page, item by item",
    "samples: undo of Enter keeps the joined paragraph in place, and Enter's paragraph in the page's face",
    ...["report.pmd", "2-garden-newsletter.pmd", "2-garden-newsletter.pmd's table"].map(
      (f) =>
        `samples: in ${f}, a drawn-only block the new items reach is papered over until the layout`,
    ),
  );

/** What each leg must run, by test title. */
export const LEG_TESTS = {
  chromium: [ENGINE_TEST, "chromium: no editing is offered, and the probe says why"],
  msedge: [ENGINE_TEST, ...EDITING_TESTS, ...FAR_TESTS, ...SAMPLE_TESTS],
  // Not FAR_TESTS or SAMPLE_TESTS yet: see far-pages.spec.ts (owed by the WebKit flip PR).
  webkit: [ENGINE_TEST, ...EDITING_TESTS],
};

function* specsOf(suite) {
  for (const spec of suite.specs ?? []) yield spec;
  for (const child of suite.suites ?? []) yield* specsOf(child);
}

/** The problems with `report` as a run of `leg`; empty when it proves the leg. */
export function judge(report, leg) {
  const want = LEG_TESTS[leg];
  if (!want) return [`unknown leg ${JSON.stringify(leg)}`];
  if (!report || !Array.isArray(report.suites)) return ["no report"];
  const problems = [];
  const seen = new Map();
  for (const suite of report.suites)
    for (const spec of specsOf(suite))
      for (const t of spec.tests ?? []) {
        // The config names its one project after the leg, so this only guards
        // a config that grows more projects. The engine itself is proved by
        // the leg's first listed test, which must pass like the rest.
        if (t.projectName !== leg) problems.push(`${spec.title}: ran as ${t.projectName}`);
        seen.set(spec.title, (seen.get(spec.title) ?? []).concat([t]));
      }
  for (const title of want) {
    const runs = seen.get(title) ?? [];
    if (runs.length !== 1) {
      problems.push(`${title}: ran ${runs.length} times, not once`);
      continue;
    }
    const [t] = runs;
    const results = t.results ?? [];
    if (t.status !== "expected" || results.length === 0) problems.push(`${title}: ${t.status}`);
    else if (results.some((r) => r.status !== "passed"))
      problems.push(`${title}: ${results.map((r) => r.status).join(", ")}`);
  }
  for (const title of seen.keys())
    if (!want.includes(title)) problems.push(`${title}: not in ${leg}'s list`);
  return problems;
}

function main() {
  const leg = process.env.PMD_EDIT_LEG;
  if (!LEG_TESTS[leg]) {
    console.error(`pmd-edit-6b-proof: PMD_EDIT_LEG must be one of ${Object.keys(LEG_TESTS)}`);
    process.exit(1);
  }
  if (process.env.PMD_EDIT_BROWSER) {
    console.error("pmd-edit-6b-proof: PMD_EDIT_BROWSER is set; a proof runs the leg's own browser");
    process.exit(1);
  }
  rmSync(REPORT, { force: true });
  // Playwright's own CLI under this Node, no shell (DEP0190 on Windows).
  const cli = path.join(ROOT, "node_modules/@playwright/test/cli.js");
  const run = spawnSync(process.execPath, [cli, "test", "-c", CONFIG, "--trace", "off"], {
    cwd: ROOT,
    stdio: "inherit",
  });
  if (!existsSync(REPORT)) {
    console.error(`pmd-edit-6b-proof: no report at ${REPORT} (playwright exit ${run.status})`);
    process.exit(1);
  }
  const problems = judge(JSON.parse(readFileSync(REPORT, "utf8")), leg);
  if (run.status !== 0) problems.push(`playwright exited ${run.status}`);
  if (problems.length) {
    console.error(`pmd-edit-6b-proof (${leg}) refused:\n  ${problems.join("\n  ")}`);
    process.exit(1);
  }
  console.log(`pmd-edit-6b-proof (${leg}): ${LEG_TESTS[leg].length} tests ran and passed`);
}

// Real paths on both sides: a symlinked checkout or a drive-letter case
// mismatch must not make the proof skip main() and exit 0 having run nothing.
const realOrNull = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
};
const self = realOrNull(fileURLToPath(import.meta.url));
if (process.argv[1] && self && realOrNull(process.argv[1]) === self) main();
