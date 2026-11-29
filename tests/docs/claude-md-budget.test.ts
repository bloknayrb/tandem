import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { claudeMdFiles, REPO_ROOT } from "./claude-md-files.js";

/**
 * Word budget for every `CLAUDE.md` (ADR-058, amended 2026-11-28: placement).
 *
 * The root file is auto-loaded into every session, and a colocated file into
 * every session that touches its directory, so each word is paid for many times.
 * The ceilings were measured when the root was slimmed; they form a ratchet:
 *
 * - a file over its ceiling fails;
 * - a file with no entry fails, so a new `CLAUDE.md` is budgeted on purpose;
 * - a file more than `SLACK` words under its ceiling fails with "lower the
 *   ceiling", so the budget only goes down;
 * - `measured` is the size the ceiling was last set from. A ceiling above it is
 *   a raise, and a raise must carry `reason`, a sentence saying why the words
 *   had to be added. Lowering a ceiling sets both numbers and drops the reason.
 *
 * Words are whitespace-separated runs. That is close to `wc -w` but not equal
 * (`wc` skips a run of non-printing characters, such as a lone em dash, in some
 * locales), so read the size from this test's failure message, not from `wc`.
 */
const SLACK = 50;

interface Budget {
  ceiling: number;
  /** The file's size when the ceiling was last set from a measurement. */
  measured: number;
  /** Required when `ceiling` is above `measured` (a raise). */
  reason?: string;
}

const BUDGETS: Record<string, Budget> = {
  "CLAUDE.md": {
    ceiling: 11163,
    measured: 11130,
    reason:
      "Step 10 audit of #2481 (2026-11-28, docs/reviews/2026-11-28-context-audit-2481-after.md): the session asked for this rule here. The indeterminate mode was spread over three files (the push half names chat:message, which is always forwarded, per #2609's review).",
  },
  "src/client/CLAUDE.md": { ceiling: 240, measured: 240 },
  "src/server/CLAUDE.md": { ceiling: 1540, measured: 1540 },
  "tests/CLAUDE.md": {
    ceiling: 215,
    measured: 168,
    reason:
      "Step 10 audit of #2481 (2026-11-28, docs/reviews/2026-11-28-context-audit-2481-after.md): the session asked for this rule here. The pull-surface harness was named only in one test header; it has its own heading.",
  },
};

function words(rel: string): number {
  return readFileSync(join(REPO_ROOT, rel), "utf-8").split(/\s+/).filter(Boolean).length;
}

describe("CLAUDE.md word budget", () => {
  const files = claudeMdFiles({ trackedOnly: true });

  it("lists the root and the three colocated files (positive control)", () => {
    for (const rel of [
      "CLAUDE.md",
      "src/server/CLAUDE.md",
      "src/client/CLAUDE.md",
      "tests/CLAUDE.md",
    ]) {
      expect(files).toContain(rel);
    }
  });

  it.each(files)("%s has a budget entry", (rel) => {
    expect(
      BUDGETS[rel],
      `${rel} has no entry in BUDGETS (tests/docs/claude-md-budget.test.ts); add one at its current size`,
    ).toBeDefined();
  });

  it.each(files)("%s is within its ceiling", (rel) => {
    const budget = BUDGETS[rel];
    if (!budget) return; // reported by the entry test above
    const n = words(rel);
    expect(
      n,
      `${rel} is ${n} words, over its ceiling of ${budget.ceiling}. Move a rule out (ADR-058's placement rule) or raise the ceiling with a reason`,
    ).toBeLessThanOrEqual(budget.ceiling);
    expect(
      budget.ceiling - n,
      `${rel} is ${n} words, more than ${SLACK} under its ceiling of ${budget.ceiling}: lower the ceiling to ${n}`,
    ).toBeLessThanOrEqual(SLACK);
  });

  it("has no entry for a file that does not exist", () => {
    const stale = Object.keys(BUDGETS).filter((rel) => !files.includes(rel));
    expect(stale, "BUDGETS names files that are gone; delete their rows").toEqual([]);
  });

  it("a ceiling above its measured size carries a reason", () => {
    for (const [rel, b] of Object.entries(BUDGETS)) {
      if (b.ceiling > b.measured) {
        expect(
          b.reason?.trim().length ?? 0,
          `${rel}'s ceiling (${b.ceiling}) is above its measured size (${b.measured}): a raise needs a reason`,
        ).toBeGreaterThan(20);
      }
    }
  });
});
