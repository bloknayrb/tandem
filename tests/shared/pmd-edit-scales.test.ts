import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LEGS, stepName, ZOOM_STEPS } from "../../scripts/pmd-fidelity/constants.js";
import { PMD_EDIT_ON_PAGES } from "../../src/shared/pmd/edit-on-pages.js";
import {
  editScaleChecked,
  PMD_EDIT_SCALES,
  PMD_EDIT_START_PT,
} from "../../src/shared/pmd/edit-scales.js";

const bounds = JSON.parse(readFileSync("scripts/pmd-fidelity/bounds.json", "utf8")) as {
  legs: Record<string, { steps: number[] }>;
  startPt: number;
};

describe("PMD_EDIT_SCALES (ADR-063 rule 7)", () => {
  it("copies each leg's passing steps from bounds.json, and none for an unrecorded leg", () => {
    expect(Object.keys(PMD_EDIT_SCALES).sort()).toEqual(Object.keys(PMD_EDIT_ON_PAGES).sort());
    for (const leg of LEGS)
      expect([...PMD_EDIT_SCALES[leg]], leg).toEqual(bounds.legs[leg]?.steps ?? []);
  });

  it("copies the start and baseline bound from bounds.json", () => {
    expect(PMD_EDIT_START_PT).toBe(bounds.startPt);
  });

  it("lists only steps the check runs", () => {
    const names = ZOOM_STEPS.map(stepName);
    for (const list of Object.values(PMD_EDIT_SCALES))
      for (const s of list) expect(names).toContain(s);
  });

  it("matches a scale to its step, and nothing between steps", () => {
    expect(editScaleChecked("msedge", 2 / 3)).toBe(true);
    expect(editScaleChecked("msedge", 1.25)).toBe(true);
    expect(editScaleChecked("msedge", 1.5 * 1)).toBe(true);
    expect(editScaleChecked("msedge", 1.15)).toBe(false);
    expect(editScaleChecked("msedge", 1.004)).toBe(false);
    expect(editScaleChecked("msedge", 0.67)).toBe(false);
    expect(editScaleChecked("msedge", 0.1 * 3 + 0.9)).toBe(true);
    expect(editScaleChecked("msedge", 2.5)).toBe(false);
    expect(editScaleChecked("msedge", 0.4)).toBe(false);
    expect(editScaleChecked("msedge", Number.NaN)).toBe(false);
    expect(editScaleChecked("chromium", 1)).toBe(false);
    // An engine the record does not name, reaching here past the type.
    expect(editScaleChecked("firefox" as "msedge", 1)).toBe(false);
    expect(editScaleChecked("toString" as "msedge", 1)).toBe(false);
  });
});
