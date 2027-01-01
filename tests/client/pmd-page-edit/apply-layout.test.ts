import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  MAX_EDIT_PAGES,
  RUN_PAGES_PER_ASK,
} from "../../../src/client/editor/pmd-page-edit/apply-layout";
import { editOffered, editWhyNot } from "../../../src/client/editor/pmd-page-edit/mode";
import type { PmdPages } from "../../../src/client/utils/pmd-pages";

describe("applyPageLayout's runs requests", () => {
  it("ask no more pages at once than the route accepts", () => {
    const route = readFileSync("src/server/mcp/routes/pmd-runs.ts", "utf8");
    const most = route.match(/export const MAX_RUN_PAGES = (\d+);/);
    expect(most).not.toBeNull();
    expect(RUN_PAGES_PER_ASK).toBe(Number(most?.[1]));
  });
});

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

describe("editOffered", () => {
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
    expect(editOffered({ ...base, live: false, unmerged: true }, "msedge", 1)).toBe(false);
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

describe("editWhyNot", () => {
  it("names the first condition that holds the button back, as editOffered judges them", () => {
    const cases: [PmdPages | null, string | null, string | null][] = [
      [base, "msedge", null],
      [null, "msedge", "no-layout"],
      [base, null, "no-engine"],
      [{ ...base, editOnPages: [] }, "msedge", "not-offered"],
      [{ ...base, live: false }, "msedge", "not-live"],
      [{ ...base, live: false, unmerged: true }, "msedge", "unmerged"],
      [{ ...base, hits: false }, "msedge", "no-hits"],
      [{ ...base, pages: 0 }, "msedge", "pages 0"],
      [{ ...base, pages: MAX_EDIT_PAGES + 1 }, "msedge", `pages ${MAX_EDIT_PAGES + 1}`],
      [{ ...base, layoutMs: 1200 }, "msedge", "slow 1200 ms"],
      [{ ...base, layoutMs: null }, "msedge", "slow unknown ms"],
    ];
    for (const [pages, engine, why] of cases) {
      const e = engine as "msedge" | null;
      expect(editWhyNot(pages, e, 1)).toBe(why);
      expect(editOffered(pages, e, 1)).toBe(why === null);
    }
    // The saved file's count waits behind a reason that the answer isn't the
    // editor's text, as applyPageLayout orders them.
    expect(editWhyNot({ ...base, live: false, pages: 500 }, "msedge", 1)).toBe("not-live");
    expect(editWhyNot({ ...base, live: false, unmerged: true, layoutMs: 9000 }, "msedge", 1)).toBe(
      "unmerged",
    );
    // Once the mode runs, the layout time does not count.
    expect(editWhyNot({ ...base, layoutMs: 1200 }, "msedge", 1, false)).toBeNull();
    expect(editWhyNot(base, "msedge", 1.23)).toBe("scale 1.23");
    vi.stubGlobal("CSS", { supports: () => false });
    try {
      expect(editWhyNot(base, "msedge", 1)).toBe("no :has");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
