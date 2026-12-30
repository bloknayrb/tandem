import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * "From the next release" is true for one release and wrong for ever after, and
 * nothing prompts anyone to come back to it: the 2026-12-30 docs audit found the
 * settings reference still promising "the next release" for what 1.0 had shipped.
 * A live document names the version instead.
 */

const ROOT = path.resolve(__dirname, "../..");

/** Records of a moment, where "the next release" is dated by the file. */
const HISTORICAL =
  /^(CHANGELOG\.md|docs\/(decisions\.md|roadmap-history\.md|roadmap-v1\.md|lessons-learned\.md|(plans|reviews|spikes|archive|superpowers|triage|designs?)\/))/;

const CLAIM = /\b(from|in|with|until)\s+the\s+next\s+release\b/gi;

function liveDocs(): string[] {
  return execFileSync("git", ["ls-files", "*.md", ".env.example"], { cwd: ROOT, encoding: "utf-8" })
    .split("\n")
    .filter((f) => /^(README|AGENTS|CONTRIBUTING)\.md$|^\.env\.example$|^docs\/|^skills\//.test(f))
    .filter((f) => !HISTORICAL.test(f));
}

describe("live docs name a version, not 'the next release'", () => {
  it("scans the documents a reader follows", () => {
    const docs = liveDocs();
    for (const f of ["README.md", ".env.example", "docs/configuration.md", "docs/user-guide.md"]) {
      expect(docs).toContain(f);
    }
  });

  it("finds the claim across a line break and in any case", () => {
    expect("From the\nnext release".match(CLAIM)).toHaveLength(1);
  });

  it("finds none", () => {
    const hits = liveDocs().flatMap((file) =>
      [...readFileSync(path.join(ROOT, file), "utf-8").matchAll(CLAIM)].map(
        (m) => `${file}: "${m[0]}"`,
      ),
    );
    expect(hits, "say which version it shipped in").toEqual([]);
  });
});
