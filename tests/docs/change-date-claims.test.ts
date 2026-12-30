import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * When a version turns MIT is a promise that can't be taken back once that version is out
 * (ADR-040, 2026-12-30 amendment): two years for every version released after 1.5.1, four years
 * for 0.29.0 to 1.5.1.
 *
 * **1.5.1 here is a fixed cut-off, not the current version.** It is written out on purpose: never
 * derive it from `package.json`, and never bump it with a release. The release procedure greps the
 * tree for the outgoing version, so on the bump after 1.5.1 `LICENSE` and `README.md` turn up as
 * hits, and "fixing" them would change the license terms.
 */

const read = (file: string) =>
  readFileSync(path.resolve(__dirname, "../..", file), "utf8").replace(/\s+/g, " ");

describe("the MIT conversion date", () => {
  it("LICENSE: two years after 1.5.1, and nothing released earlier changes", () => {
    const changeDate = read("LICENSE").match(/Change Date: (.*?) Change License:/)?.[1];
    expect(changeDate).toBe(
      "For each version of the Licensed Work first made publicly available after version 1.5.1 " +
        "was, two years from the date that version is first made publicly available. Version " +
        "1.5.1, and every version made publicly available before it, keeps the Change Date, if " +
        "any, stated in the license text published with that version.",
    );
  });

  it("the README and licensing-terms.md state the same rule", () => {
    const readme = read("README.md");
    expect(readme).toContain(
      "every version released after 1.5.1 converts to the MIT License two years after its release",
    );
    expect(readme).toContain("Versions 0.29.0 to 1.5.1 convert after four years");

    const terms = read("docs/licensing-terms.md");
    expect(terms).toMatch(/two years from the date each version[^.]*released after 1\.5\.1/);
    expect(terms).toContain("Versions 0.29.0 to 1.5.1 keep the four years");
  });
});
