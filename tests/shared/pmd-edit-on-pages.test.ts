import { describe, expect, it } from "vitest";
import { REQUIRED_6B_LEGS, REQUIRED_LEGS } from "../../scripts/pmd-fidelity/constants.js";
import { editOnPagesAnywhere, PMD_EDIT_ON_PAGES } from "../../src/shared/pmd/edit-on-pages.js";

describe("Edit on pages flag (ADR-063 rule 7)", () => {
  it("turns an engine on only once its fidelity and end-to-end legs are both required", () => {
    for (const [engine, on] of Object.entries(PMD_EDIT_ON_PAGES)) {
      if (!on) continue;
      expect(REQUIRED_LEGS as readonly string[], `${engine}: fidelity (6a)`).toContain(engine);
      expect(REQUIRED_6B_LEGS as readonly string[], `${engine}: end-to-end (6b)`).toContain(engine);
    }
  });

  it("names exactly the fidelity check's legs", () => {
    expect(Object.keys(PMD_EDIT_ON_PAGES).sort()).toEqual(["chromium", "msedge", "webkit"]);
  });

  it("is dark everywhere today", () => {
    expect(editOnPagesAnywhere()).toBe(false);
    expect(editOnPagesAnywhere({ chromium: false, msedge: true, webkit: false })).toBe(true);
  });
});
