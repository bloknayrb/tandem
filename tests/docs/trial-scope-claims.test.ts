import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The editor is free with or without a license; only the AI features are on a
 * trial (LICENSE's keyless grant, ADR-040). Copy that calls it a trial of
 * Tandem tells a reader their editor stops after 14 days.
 *
 * What each surface renders is asserted beside that surface (`license-ui.test.ts`,
 * `live-regions.test.ts`, `tests/cli/license.test.ts`). This file keeps the
 * whole-app phrasings out of everything a user reads.
 */

const ROOT = path.resolve(__dirname, "../..");

const READER_FACING = [
  "src/client",
  "src/cli",
  "src/server",
  "src/shared",
  "src-tauri/src",
  "skills",
  "sample",
  "README.md",
  "docs/user-guide.md",
  "docs/licensing-explained.md",
];

const WHOLE_APP_TRIAL = [
  /\btandem(?:['’]s)?\s+(?:free\s+)?trial\b/i,
  /\btrial\s+of\s+tandem\b/i,
  /\btry\s+tandem\s+free\b/i,
  /\btandem\s+is\s+free\s+for\s+(?:the\s+first\s+)?\d+\s+days\b/i,
  /\byou\s+buy\s+tandem\b/i,
];

/** The phrases found, with whitespace collapsed: Svelte copy and Markdown both wrap. */
function wholeAppTrialPhrases(text: string): string[] {
  const flat = text.replace(/\s+/g, " ");
  return WHOLE_APP_TRIAL.flatMap((re) => flat.match(re)?.[0] ?? []);
}

describe("the trial is of the AI features, never of Tandem", () => {
  it("no reader-facing file calls it a trial of the whole app", () => {
    const files = execFileSync("git", ["ls-files", "-z", "--", ...READER_FACING], {
      cwd: ROOT,
      encoding: "utf8",
    })
      .split("\0")
      .filter((f) => /\.(ts|svelte|js|mjs|rs|md|html)$/.test(f));
    expect(files).toContain("src/client/components/LicenseBanner.svelte");
    expect(files).toContain("README.md");

    const found = files.flatMap((f) =>
      wholeAppTrialPhrases(readFileSync(path.join(ROOT, f), "utf8")).map((p) => `${f}: "${p}"`),
    );
    expect(found, 'Say "free trial of the AI features" (AI_TRIAL_PHRASE).').toEqual([]);
  });

  it.each([
    "9 of 14 days left in your Tandem trial.",
    "You're on a 14-day Tandem\n          trial.",
    "Start your free trial of Tandem",
    "You buy Tandem once.",
    "Tandem is free for 14 days",
  ])("recognizes %j", (text) => {
    expect(wholeAppTrialPhrases(text)).toHaveLength(1);
  });

  it("accepts the real copy", () => {
    expect(
      wholeAppTrialPhrases("9 of 14 days left in your free trial of the AI features."),
    ).toEqual([]);
  });
});
