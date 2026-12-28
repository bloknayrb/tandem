/**
 * Which browser engines this server offers "Edit on pages" to (ADR-063 rule 7):
 * `PMD_EDIT_ON_PAGES`, plus one engine lit for the page-editing E2E harness
 * only.
 *
 * The harness lights an engine only when BOTH hold: the server's argv carries
 * `--tandem-e2e-harness` (which only `scripts/e2e-server.mjs` adds, and no
 * shipped launcher passes; see `models/dev-allowance-build.ts` for why argv is
 * the fact), and `TANDEM_PMD_EDIT_HARNESS` names the engine exactly. So an
 * exported shell variable alone lights nothing in the desktop app or the npm
 * `tandem`, and the ordinary E2E and perf runs (which set it to "") stay dark; only
 * tests/pmd-edit/playwright.config.ts names an engine.
 * The window learns the answer from the pages reply's `editOnPages`, never
 * from a build define, so the shipped client needs no harness branch.
 *
 * What it does not stop is whoever sets both the server's command line and
 * its environment, that is, code already running as the user, which can do
 * anything Tandem does (docs/security.md, "A `.pmd`'s fonts in Tandem's window"). `tests/server/pmd-edit-engines.test.ts` and
 * `tests/scripts/models-dev-allowance-wiring.test.ts` pin the readers.
 */
import { PMD_EDIT_ON_PAGES, type PmdPagesEngine } from "../../shared/pmd/edit-on-pages.js";
import { E2E_HARNESS_ARGV_FLAG } from "../models/dev-allowance-build.js";

/** The variable naming the one engine the harness lights. */
export const PMD_EDIT_HARNESS_ENV = "TANDEM_PMD_EDIT_HARNESS";

export function pmdEditEngines(
  argv: readonly string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
  flags: Record<PmdPagesEngine, boolean> = PMD_EDIT_ON_PAGES,
): Record<PmdPagesEngine, boolean> {
  const named = env[PMD_EDIT_HARNESS_ENV];
  if (!argv.includes(E2E_HARNESS_ARGV_FLAG) || named === undefined) return flags;
  if (!Object.hasOwn(flags, named)) return flags;
  return { ...flags, [named]: true };
}
