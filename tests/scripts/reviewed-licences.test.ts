/**
 * reviewed-licences.json records the owner's decisions on licences outside the
 * permissive allowlist. An entry that only says a decision is owed must not let
 * the notices generator pass (#2882 review 4): generate.mjs counts an entry only
 * when its status is `accepted <date>: …`, and this test fails on any other.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "../..");
const dir = path.join(root, "scripts/third-party-notices");
const ACCEPTED = /^accepted \d{4}-\d{2}-\d{2}\b/;

describe("reviewed-licences.json", () => {
  const entries: Record<string, { license: string; status: string }> = JSON.parse(
    readFileSync(path.join(dir, "reviewed-licences.json"), "utf8"),
  ).entries;

  it("holds only entries the owner has accepted", () => {
    const pending = Object.entries(entries)
      .filter(([, e]) => !ACCEPTED.test(e.status))
      .map(([key]) => key);
    expect(pending).toEqual([]);
  });

  it("is read by a generator that refuses an entry not yet accepted", () => {
    const source = readFileSync(path.join(dir, "generate.mjs"), "utf8");
    expect(source).toContain(String.raw`/^accepted \d{4}-\d{2}-\d{2}\b/.test(entry.status)`);
    expect(source).toMatch(/else if \(!isAccepted\(reviewed\[key\]\)\)/);
  });
});
