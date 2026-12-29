import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  MAX_EDIT_PAGES,
  RUN_PAGES_PER_ASK,
} from "../../../src/client/editor/pmd-page-edit/apply-layout";
import { editOffered } from "../../../src/client/editor/pmd-page-edit/mode";
import type { PmdPages } from "../../../src/client/utils/pmd-pages";

describe("applyPageLayout's runs requests", () => {
  it("ask no more pages at once than the route accepts", () => {
    const route = readFileSync("src/server/mcp/routes/pmd-runs.ts", "utf8");
    const most = route.match(/export const MAX_RUN_PAGES = (\d+);/);
    expect(most).not.toBeNull();
    expect(RUN_PAGES_PER_ASK).toBe(Number(most?.[1]));
  });
});

describe("editOffered", () => {
  const base: PmdPages = {
    key: "k",
    pages: 2,
    width: 612,
    height: 792,
    labels: ["1", "2"],
    problems: [],
    carriesFonts: true,
    replacedImages: 0,
    live: true,
    unmerged: false,
    hits: true,
    kinds: [],
    editOnPages: ["msedge"],
    layoutMs: 40,
  };

  it("offers the mode for a live, merged layout with hits, at a checked scale", () => {
    expect(editOffered(base, "msedge", 1)).toBe(true);
    // Not in a browser that cannot read the collapsed paragraph's selector.
    vi.stubGlobal("CSS", { supports: () => false });
    try {
      expect(editOffered(base, "msedge", 1)).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("offers no button for a layout applyPageLayout would refuse for good", () => {
    expect(editOffered({ ...base, live: false }, "msedge", 1)).toBe(false);
    expect(editOffered({ ...base, unmerged: true }, "msedge", 1)).toBe(false);
    expect(editOffered({ ...base, hits: false }, "msedge", 1)).toBe(false);
    expect(editOffered({ ...base, editOnPages: [] }, "msedge", 1)).toBe(false);
  });

  it("judges rule 7's layout time at entry only, and the page ceiling always", () => {
    expect(editOffered({ ...base, layoutMs: 999 }, "msedge", 1)).toBe(true);
    expect(editOffered({ ...base, layoutMs: 1000 }, "msedge", 1)).toBe(false);
    expect(editOffered({ ...base, layoutMs: null }, "msedge", 1)).toBe(false);
    // Once the mode runs, a slower layout does not end it.
    expect(editOffered({ ...base, layoutMs: 5000 }, "msedge", 1, false)).toBe(true);
    expect(editOffered({ ...base, pages: MAX_EDIT_PAGES }, "msedge", 1, false)).toBe(true);
    expect(editOffered({ ...base, pages: MAX_EDIT_PAGES + 1 }, "msedge", 1, false)).toBe(false);
  });
});
