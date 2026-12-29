import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { claudeMdFiles, REPO_ROOT } from "./claude-md-files.js";

/**
 * Word budget for every `CLAUDE.md` (ADR-058, amended 2026-11-28 and 2026-12-29: placement).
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

/**
 * Claude Code cuts a folder's `CLAUDE.md` at 40,000 characters on a model with a
 * 200K context (its docs, 2026-12-29), and says nothing in the file about it.
 */
const MAX_CHARS = 40_000;

interface Budget {
  ceiling: number;
  /** The file's size when the ceiling was last set from a measurement. */
  measured: number;
  /** Required when `ceiling` is above `measured` (a raise). */
  reason?: string;
}

const BUDGETS: Record<string, Budget> = {
  "CLAUDE.md": { ceiling: 2319, measured: 2319 },
  "src/CLAUDE.md": { ceiling: 2935, measured: 2935 },
  "src/client/CLAUDE.md": { ceiling: 684, measured: 684 },
  "src/server/CLAUDE.md": { ceiling: 5086, measured: 5086 },
  "src-tauri/CLAUDE.md": { ceiling: 657, measured: 657 },
  "infra/CLAUDE.md": { ceiling: 279, measured: 279 },
  ".github/CLAUDE.md": { ceiling: 575, measured: 575 },
  "tests/CLAUDE.md": { ceiling: 730, measured: 730 },
};

function words(rel: string): number {
  return readFileSync(join(REPO_ROOT, rel), "utf-8").split(/\s+/).filter(Boolean).length;
}

describe("CLAUDE.md word budget", () => {
  const files = claudeMdFiles({ trackedOnly: true });

  it("lists the root and the folder files (positive control)", () => {
    for (const rel of [
      "CLAUDE.md",
      "src/CLAUDE.md",
      "src/server/CLAUDE.md",
      "src/client/CLAUDE.md",
      "src-tauri/CLAUDE.md",
      "infra/CLAUDE.md",
      ".github/CLAUDE.md",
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

  it.each(files)("%s is under the size Claude Code cuts at", (rel) => {
    const n = readFileSync(join(REPO_ROOT, rel), "utf-8").length;
    expect(n, `${rel} is ${n} characters; the end of it would not load`).toBeLessThan(MAX_CHARS);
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
